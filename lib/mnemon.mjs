/**
 * DSH `dsh-mnemon` 长期记忆只读桥接器。
 *
 * 职责边界：
 *   - 仅做只读查询，绝不修改、写入或干扰 `dsh-mnemon` 的原有状态与调度逻辑；
 *   - 优先调用 Host 上已注册的 `ctx.get('mnemonRemote').read('runtime-memory' | 'documents', ...)`；
 *   - 若 `mnemonRemote` 暂未就绪，优雅降级为只读本机 `~/.mnemon/runtime/memories.json` 与 `documents/index.json`；
 *   - 将记忆压缩为精简、有上限预算的上下文前缀，并生成稳定 `digest`，
 *     供路由层按「每个外部会话首轮或记忆更新时仅注入一次」策略使用，避免每轮重复消耗 token。
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** 注入上下文的最大字符预算，防止长记忆膨胀消耗过多 token。 */
const DEFAULT_MAX_CHARS = 3600

/** 重要度排序权重：critical > normal > low。 */
const IMPORTANCE_RANK = {
  critical: 0,
  normal: 1,
  low: 2,
}

/**
 * 解析本机 Mnemon 数据根目录（优先环境变量 `MNEMON_HOME`，否则 `~/.mnemon`）。
 *
 * @param {string} [customDir] - 自定义目录（测试用）
 * @returns {string} 绝对路径
 */
export function resolveMnemonHome(customDir) {
  if (typeof customDir === 'string' && customDir.trim()) return resolve(customDir.trim())
  if (typeof process.env.MNEMON_HOME === 'string' && process.env.MNEMON_HOME.trim()) {
    return resolve(process.env.MNEMON_HOME.trim())
  }
  return join(homedir(), '.mnemon')
}

/**
 * 安全解包 `mnemonRemote.read(...)` 返回的 `{ ok, value }` 结果。
 *
 * @param {unknown} response - 响应对象
 * @returns {any} 成功值或 undefined
 */
function unwrapMnemonResponse(response) {
  if (!response || typeof response !== 'object') return undefined
  if ('ok' in response) {
    return response.ok ? response.value : undefined
  }
  return response
}

/**
 * 从磁盘只读加载 `~/.mnemon/runtime/memories.json`（降级路径）。
 *
 * @param {string} mnemonHome - Mnemon 数据目录
 * @returns {object | undefined} 兼容 RuntimeMemorySnapshot 的只读快照
 */
function readRuntimeSnapshotFromDisk(mnemonHome) {
  const filePath = join(mnemonHome, 'runtime', 'memories.json')
  try {
    if (!existsSync(filePath)) return undefined
    const raw = readFileSync(filePath, 'utf8')
    if (!raw.trim()) return undefined
    const parsed = JSON.parse(raw)
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : (Array.isArray(parsed) ? parsed : [])
    const revision = typeof parsed?.revision === 'string' && parsed.revision
      ? parsed.revision
      : createHash('sha256').update(raw).digest('hex').slice(0, 16)
    return {
      revision,
      entries,
      source: 'disk',
    }
  } catch {
    return undefined
  }
}

/**
 * 从磁盘只读加载 `~/.mnemon/documents/index.json`（降级路径）。
 *
 * @param {string} mnemonHome - Mnemon 数据目录
 * @returns {object | undefined} 兼容 DocumentSnapshot 的只读快照
 */
function readDocumentsSnapshotFromDisk(mnemonHome) {
  const filePath = join(mnemonHome, 'documents', 'index.json')
  try {
    if (!existsSync(filePath)) return undefined
    const raw = readFileSync(filePath, 'utf8')
    if (!raw.trim()) return undefined
    const parsed = JSON.parse(raw)
    const documents = Array.isArray(parsed?.documents) ? parsed.documents : []
    const revision = createHash('sha256').update(raw).digest('hex').slice(0, 16)
    return {
      revision,
      documents,
      source: 'disk',
    }
  } catch {
    return undefined
  }
}

/**
 * 对单条记忆文本做精简归一化（压平多余空行与长度裁剪）。
 *
 * @param {string} text - 原始文本
 * @param {number} maxLen - 最大长度
 * @returns {string} 精简文本
 */
function compactLine(text, maxLen = 280) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`
}

/**
 * 将 Mnemon 运行时记忆与活跃文档快照格式化为紧凑上下文前缀与唯一摘要。
 *
 * @param {{runtimeSnapshot?: object, documentsSnapshot?: object, maxChars?: number}} input - 快照输入
 * @returns {{contextText: string, digest: string, stats: {userCount: number, memoryCount: number, docCount: number}} | undefined} 格式化结果；无有效记忆时返回 undefined
 */
export function formatMnemonContext(input) {
  const maxChars = typeof input?.maxChars === 'number' && input.maxChars >= 400
    ? input.maxChars
    : DEFAULT_MAX_CHARS
  const rawEntries = Array.isArray(input?.runtimeSnapshot?.entries) ? input.runtimeSnapshot.entries : []
  const rawDocs = Array.isArray(input?.documentsSnapshot?.documents) ? input.documentsSnapshot.documents : []

  const sortEntries = (list) => [...list].sort((a, b) => {
    const pinDiff = (b?.pinned ? 1 : 0) - (a?.pinned ? 1 : 0)
    if (pinDiff !== 0) return pinDiff
    const rankA = IMPORTANCE_RANK[a?.importance] ?? 1
    const rankB = IMPORTANCE_RANK[b?.importance] ?? 1
    if (rankA !== rankB) return rankA - rankB
    return String(b?.updated_at ?? '').localeCompare(String(a?.updated_at ?? ''))
  })

  const userEntries = sortEntries(rawEntries.filter((entry) => entry?.target === 'user' && typeof entry?.content === 'string' && entry.content.trim()))
  const memoryEntries = sortEntries(rawEntries.filter((entry) => entry?.target === 'memory' && typeof entry?.content === 'string' && entry.content.trim()))
  const activeDocs = rawDocs
    .filter((doc) => doc && doc.status === 'active' && typeof doc.title === 'string' && doc.title.trim())
    .sort((a, b) => String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? '')))

  if (userEntries.length === 0 && memoryEntries.length === 0 && activeDocs.length === 0) {
    return undefined
  }

  const lines = [
    '<dsh-mnemon-memory readonly="true">',
    '以下为 DeepSeek Harness (dsh-mnemon) 共享的长期记忆与项目档案摘要，供本会话参考（与原生模型保持一致偏好与约定）：',
  ]
  let currentLength = lines.join('\n').length
  let userCount = 0
  let memoryCount = 0
  let docCount = 0

  const appendSection = (heading, items, onAdded) => {
    if (items.length === 0 || currentLength >= maxChars - 120) return
    const sectionHeader = `\n${heading}`
    if (currentLength + sectionHeader.length >= maxChars - 80) return
    const addedLines = []
    let len = currentLength + sectionHeader.length
    for (const line of items) {
      const candidate = `\n- ${line}`
      if (len + candidate.length > maxChars - 40) break
      addedLines.push(candidate)
      len += candidate.length
      onAdded()
    }
    if (addedLines.length > 0) {
      lines.push(`${sectionHeader}${addedLines.join('')}`)
      currentLength = len
    }
  }

  appendSection(
    '[用户偏好与档案 USER.md]',
    userEntries.map((entry) => {
      const tag = entry.pinned ? '[置顶] ' : (entry.importance === 'critical' ? '[重要] ' : '')
      return `${tag}${compactLine(entry.content, 240)}`
    }),
    () => { userCount += 1 },
  )

  appendSection(
    '[长期工作规则 MEMORY.md]',
    memoryEntries.map((entry) => {
      const tag = entry.pinned ? '[置顶] ' : (entry.importance === 'critical' ? '[重要] ' : '')
      return `${tag}${compactLine(entry.content, 240)}`
    }),
    () => { memoryCount += 1 },
  )

  appendSection(
    '[活跃项目档案 Documents]',
    activeDocs.slice(0, 8).map((doc) => {
      const title = compactLine(doc.title, 80)
      const desc = compactLine(doc.description || doc.excerpt || '', 180)
      return desc ? `${title}：${desc}` : title
    }),
    () => { docCount += 1 },
  )

  if (userCount === 0 && memoryCount === 0 && docCount === 0) {
    return undefined
  }

  lines.push('</dsh-mnemon-memory>')
  const contextText = lines.join('\n')
  const digest = createHash('sha256')
    .update(String(input?.runtimeSnapshot?.revision ?? ''))
    .update('|')
    .update(String(input?.documentsSnapshot?.revision ?? ''))
    .update('|')
    .update(contextText)
    .digest('hex')
    .slice(0, 24)

  return {
    contextText,
    digest,
    stats: {
      userCount,
      memoryCount,
      docCount,
    },
  }
}

/**
 * 读取当前工作区/会话的 Mnemon 运行时记忆快照（只读、优雅降级）。
 *
 * 优先级：
 *   1. Host 侧 `ctx.get('mnemonRemote').read('runtime-memory' | 'documents', { sessionId, workspaceId })`；
 *   2. 本机磁盘只读降级 `~/.mnemon/runtime/memories.json` 与 `~/.mnemon/documents/index.json`。
 *
 * @param {object} options - 查询选项
 * @param {object} [options.ctx] - DSH Cordis 上下文
 * @param {string} [options.sessionId] - 当前 DSH 会话 ID
 * @param {string} [options.workspaceId] - 当前工作区目录（绝对路径）
 * @param {string} [options.mnemonHome] - 自定义 Mnemon 数据目录（测试用）
 * @param {number} [options.maxChars] - 最大字符预算
 * @param {AbortSignal} [options.signal] - 中止信号
 * @returns {Promise<{contextText: string, digest: string, source: 'rpc' | 'disk', stats: {userCount: number, memoryCount: number, docCount: number}} | undefined>} 快照结果
 */
export async function readMnemonSnapshot(options = {}) {
  const { ctx, sessionId, workspaceId, mnemonHome, maxChars, signal } = options
  let runtimeSnapshot
  let documentsSnapshot
  let source = 'disk'

  let mnemonRemote
  try {
    mnemonRemote = ctx?.get?.('mnemonRemote') ?? ctx?.mnemonRemote
  } catch {
    mnemonRemote = undefined
  }

  if (mnemonRemote && typeof mnemonRemote.read === 'function') {
    const payload = {
      ...(sessionId ? { sessionId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    }
    const [rtRes, docRes] = await Promise.allSettled([
      mnemonRemote.read('runtime-memory', payload, signal),
      mnemonRemote.read('documents', payload, signal),
    ])
    if (rtRes.status === 'fulfilled') {
      runtimeSnapshot = unwrapMnemonResponse(rtRes.value)
    }
    if (docRes.status === 'fulfilled') {
      documentsSnapshot = unwrapMnemonResponse(docRes.value)
    }
    if (runtimeSnapshot || documentsSnapshot) {
      source = 'rpc'
    }
  }

  if (!runtimeSnapshot && !documentsSnapshot) {
    const home = resolveMnemonHome(mnemonHome)
    runtimeSnapshot = readRuntimeSnapshotFromDisk(home)
    documentsSnapshot = readDocumentsSnapshotFromDisk(home)
    source = 'disk'
  }

  const formatted = formatMnemonContext({
    runtimeSnapshot,
    documentsSnapshot,
    maxChars,
  })
  if (!formatted) return undefined
  return {
    ...formatted,
    source,
  }
}
