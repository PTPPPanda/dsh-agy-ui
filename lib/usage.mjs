/**
 * `agy usage --json` 输出解析与额度查询。
 *
 * 凭证边界：本模块不读取、不复制任何 Antigravity 凭证文件；
 * 鉴权与额度查询全部由本机 `agy` 子进程自行完成。
 */

import { execFile } from 'node:child_process'

/** 默认低额度预警阈值（20%）。 */
export const DEFAULT_LOW_QUOTA_THRESHOLD = 0.2

/** 每个来源独立合并请求。失败保留快照，推送优先于更早发出的查询。 */
export class UsageCache {
  constructor(ttl = 60_000) {
    this.ttl = ttl
    this.failures = 0
    this.nextRefreshAt = 0
    this.manualAfter = 0
  }

  update(snapshot) {
    this.value = snapshot
    this.error = undefined
    this.failures = 0
    this.nextRefreshAt = Date.now() + this.ttl
  }

  refresh(force, load) {
    if (this.pending) return this.pending
    if (Date.now() < (force ? this.manualAfter : this.nextRefreshAt)) return Promise.resolve()
    this.pending = this.run(load).finally(() => {
      this.manualAfter = Date.now() + 5_000
      this.pending = undefined
    })
    return this.pending
  }

  async run(load) {
    const previous = this.value
    try {
      const snapshot = await load()
      if (this.value === previous) this.update(snapshot)
    } catch (error) {
      if (this.value === previous) {
        this.error = error instanceof Error ? error.message : String(error)
        this.failures++
        const delay = Math.min(300_000, 60_000 * 2 ** (this.failures - 1))
        this.nextRefreshAt = Date.now() + delay
      }
    }
  }
}

/**
 * 把比例数值钳位到 [0, 1]。
 *
 * @param {unknown} value - 原始数值
 * @returns {number | undefined} 钳位后的比例
 */
function clampFraction(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * 从 `agy usage --json` 的 `response` 文本兜底解析分组与额度桶。
 *
 * 文本每行形如：`Gemini Models\tWeekly Limit Remaining\t57%\t2026-12-30T12:54:45Z`。
 *
 * @param {string} responseText - 纯文本表格
 * @param {number} threshold - 低额度阈值
 * @returns {Array<{name: string, description: string, minRemainingFraction: number, minRemainingPercent: number, hasLowQuota: boolean, buckets: Array<object>}>} 分组列表
 */
function parseResponseFallback(responseText, threshold) {
  const byGroup = new Map()
  for (const rawLine of String(responseText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t').map((part) => part.trim())
    if (parts.length < 3) continue
    const [groupName, bucketName, percentRaw, resetTime = ''] = parts
    const match = /^(\d+(?:\.\d+)?)%$/.exec(percentRaw)
    if (!match) continue
    const fraction = clampFraction(Number(match[1]) / 100)
    if (fraction === undefined) continue
    const percent = Math.round(fraction * 100)
    const lowerName = bucketName.toLowerCase()
    const window = lowerName.includes('week')
      ? 'weekly'
      : (lowerName.includes('5') || lowerName.includes('five') ? '5h' : 'other')
    const id = `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${window}`
    if (!byGroup.has(groupName)) {
      byGroup.set(groupName, {
        name: groupName,
        description: '',
        buckets: [],
      })
    }
    byGroup.get(groupName).buckets.push({
      id,
      name: bucketName,
      description: '',
      window,
      remainingFraction: fraction,
      remainingPercent: percent,
      resetTime,
      low: fraction < threshold,
    })
  }
  return [...byGroup.values()].map(summarizeGroup)
}

/**
 * 为单个模型分组补齐汇总字段。
 *
 * @param {{name: string, description: string, buckets: Array<object>}} group - 原始分组
 * @returns {object} 带汇总字段的分组
 */
function summarizeGroup(group) {
  const fractions = group.buckets.map((bucket) => bucket.remainingFraction)
  const minRemainingFraction = fractions.length > 0 ? Math.min(...fractions) : 1
  return {
    name: group.name,
    description: group.description,
    minRemainingFraction,
    minRemainingPercent: Math.round(minRemainingFraction * 100),
    hasLowQuota: group.buckets.some((bucket) => bucket.low),
    buckets: group.buckets,
  }
}

/**
 * 解析 `agy usage --json` 的标准输出。
 *
 * @param {string} stdout - 命令标准输出
 * @param {{threshold?: number, fetchedAt?: number}} [options] - 解析选项
 * @returns {object} 规范化的额度快照
 */
export function parseUsage(stdout, options = {}) {
  const threshold = clampFraction(options.threshold) ?? DEFAULT_LOW_QUOTA_THRESHOLD
  const fetchedAt = typeof options.fetchedAt === 'number' ? options.fetchedAt : Date.now()
  const trimmed = String(stdout ?? '').trim()
  if (!trimmed) throw new Error('agy usage returned empty output')

  let payload
  try {
    payload = JSON.parse(trimmed)
  } catch (error) {
    throw new Error(`agy usage returned invalid JSON: ${String(error)}`)
  }

  if (payload?.status && payload.status !== 'SUCCESS') {
    throw new Error(`agy usage status=${payload.status}`)
  }

  const data = payload?.command?.data
  const rawGroups = Array.isArray(data?.groups) ? data.groups : []
  let groups = rawGroups
    .filter((group) => group && typeof group === 'object')
    .map((group) => {
      const rawBuckets = Array.isArray(group.buckets) ? group.buckets : []
      const buckets = rawBuckets
        .map((bucket, index) => {
          const fraction = clampFraction(bucket?.remaining_fraction ?? bucket?.remainingFraction)
          if (fraction === undefined) return undefined
          const window = typeof bucket?.window === 'string' && bucket.window ? bucket.window : 'other'
          const name = typeof bucket?.name === 'string' && bucket.name ? bucket.name : window
          const id = typeof bucket?.id === 'string' && bucket.id ? bucket.id : `${group.name ?? 'group'}-${index}`
          return {
            id,
            name,
            description: typeof bucket?.description === 'string' ? bucket.description : '',
            window,
            remainingFraction: fraction,
            remainingPercent: Math.round(fraction * 100),
            resetTime: typeof (bucket?.reset_time ?? bucket?.resetTime) === 'string'
              ? (bucket.reset_time ?? bucket.resetTime)
              : '',
            low: fraction < threshold,
          }
        })
        .filter(Boolean)

      return summarizeGroup({
        name: typeof group.name === 'string' && group.name ? group.name : 'Unknown',
        description: typeof group.description === 'string' ? group.description : '',
        buckets,
      })
    })
    .filter((group) => group.buckets.length > 0)

  if (groups.length === 0 && typeof payload?.response === 'string') {
    groups = parseResponseFallback(payload.response, threshold)
  }

  if (groups.length === 0) {
    throw new Error('agy usage returned no quota groups')
  }

  const allBuckets = groups.flatMap((group) => group.buckets)
  const minRemainingFraction = Math.min(...allBuckets.map((bucket) => bucket.remainingFraction))
  const lowCount = allBuckets.filter((bucket) => bucket.low).length

  return {
    ready: true,
    fetchedAt,
    stale: false,
    threshold,
    hasLowQuota: lowCount > 0,
    lowCount,
    minRemainingFraction,
    minRemainingPercent: Math.round(minRemainingFraction * 100),
    description: typeof data?.description === 'string' ? data.description : '',
    groups,
  }
}

/**
 * 执行一次 `agy usage --json`。
 *
 * @param {string} command - `agy` 可执行路径
 * @param {number} timeout - 超时毫秒数
 * @returns {Promise<string>} 标准输出
 */
function execUsageOnce(command, timeout) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      ['usage', '--json'],
      { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = [stderr, stdout].map((part) => String(part ?? '').trim()).find(Boolean)
          const reason = error instanceof Error ? error.message : String(error)
          reject(new Error(`agy usage failed: ${detail || reason}`))
          return
        }
        resolve(stdout)
      },
    )
  })
}

/**
 * 调用本机 `agy usage --json` 并返回解析后的实时额度快照。
 *
 * 遇到代理瞬断（如偶发 EOF）时自动轻量重试一次。
 *
 * @param {object} options - 查询选项
 * @param {string} options.command - `agy` 可执行文件的绝对路径
 * @param {number} [options.timeoutMs] - 单次超时毫秒数
 * @param {number} [options.threshold] - 低额度预警阈值（默认 0.2）
 * @param {number} [options.retries] - 失败重试次数（默认 1）
 * @returns {Promise<object>} 额度快照
 */
export async function fetchUsage(options) {
  const timeout = options.timeoutMs ?? 30_000
  const retries = options.retries ?? 1
  let lastError
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const stdout = await execUsageOnce(options.command, timeout)
      return parseUsage(stdout, { threshold: options.threshold, fetchedAt: Date.now() })
    } catch (error) {
      lastError = error
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
    }
  }
  throw lastError
}
