/**
 * 插件持久化存储：统一管理 `~/.dsh/plugin-data/dsh-agy-ui/` 下的运行时开关与会话绑定。
 *
 * 设计要点：
 *   - 零第三方依赖，仅使用 Node 内置 fs / path / os；
 *   - 写入采用原子替换（同目录临时文件 + rename），避免并发或异常退出损坏 JSON；
 *   - 绝不接触 Antigravity 或 Codex 的任何凭证目录。
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/**
 * 解析 DSH 数据根目录下的插件数据路径（默认 `~/.dsh/plugin-data/dsh-agy-ui`）。
 *
 * @param {string} [customDir] - 测试或自定义数据目录
 * @returns {string} 绝对路径
 */
export function resolvePluginDataDir(customDir) {
  if (typeof customDir === 'string' && customDir.trim().length > 0) {
    return resolve(customDir.trim())
  }
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim().length > 0
    ? resolve(process.env.DSH_HOME.trim())
    : join(homedir(), '.dsh')
  return join(dshHome, 'plugin-data', 'dsh-agy-ui')
}

/**
 * 原子写入 JSON 文件。
 *
 * @param {string} filePath - 目标文件路径
 * @param {unknown} data - 待序列化数据
 */
function writeJsonAtomic(filePath, data) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tempPath = join(dir, `.${randomUUID()}.tmp`)
  const payload = `${JSON.stringify(data, null, 2)}\n`
  try {
    writeFileSync(tempPath, payload, 'utf8')
    renameSync(tempPath, filePath)
  } catch (error) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {
      // 忽略清理临时文件失败。
    }
    throw error
  }
}

/**
 * 安全读取 JSON 文件；不存在或损坏时返回 undefined。
 *
 * @param {string} filePath - 文件路径
 * @returns {any} 解析结果或 undefined
 */
function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return undefined
    const raw = readFileSync(filePath, 'utf8')
    if (!raw.trim()) return undefined
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/** 允许持久化的运行时功能开关白名单与默认值。 */
export const DEFAULT_RUNTIME_SETTINGS = Object.freeze({
  routingEnabled: true,
  agyEnabled: true,
  codexEnabled: true,
  imagePassthrough: true,
  resumeBindings: true,
  shareMnemonMemory: true,
  followDshPermissions: true,
  codexUltrafast: false,
})

const BOOLEAN_SETTING_KEYS = Object.keys(DEFAULT_RUNTIME_SETTINGS)

/**
 * 运行时功能开关持久化仓库（`settings.json`）。
 */
export class SettingsStore {
  /**
   * @param {{dataDir?: string, defaults?: Partial<typeof DEFAULT_RUNTIME_SETTINGS>}} [options] - 选项
   */
  constructor(options = {}) {
    this.dataDir = resolvePluginDataDir(options.dataDir)
    this.filePath = join(this.dataDir, 'settings.json')
    this.defaults = {
      ...DEFAULT_RUNTIME_SETTINGS,
      ...sanitizeSettingsPatch(options.defaults ?? {}),
    }
    this.state = { ...this.defaults }
    /** @type {Set<string>} 磁盘 settings.json 中明确保存过的键集合 */
    this.savedKeys = new Set()
    this.load()
  }

  /**
   * 判断某个开关是否已在磁盘 `settings.json` 中显式保存过。
   *
   * @param {string} key - 开关名
   * @returns {boolean} 是否存在
   */
  hasSaved(key) {
    return this.savedKeys.has(key)
  }

  /**
   * 从磁盘加载已保存的开关；若磁盘未保存某字段则保留默认值。
   *
   * @returns {typeof DEFAULT_RUNTIME_SETTINGS} 当前开关快照
   */
  load() {
    const parsed = readJsonSafe(this.filePath)
    const saved = parsed && typeof parsed === 'object'
      ? sanitizeSettingsPatch(parsed.settings ?? parsed)
      : {}
    this.savedKeys = new Set(Object.keys(saved))
    this.state = {
      ...this.defaults,
      ...saved,
    }
    return this.get()
  }

  /**
   * 返回当前生效的开关浅拷贝。
   *
   * @returns {typeof DEFAULT_RUNTIME_SETTINGS} 当前开关快照
   */
  get() {
    return { ...this.state }
  }

  /**
   * 更新一个或多个开关并立即原子落盘。
   *
   * @param {Record<string, unknown>} patch - 局部开关更新
   * @returns {{settings: typeof DEFAULT_RUNTIME_SETTINGS, changed: string[]}} 更新结果
   */
  update(patch) {
    const clean = sanitizeSettingsPatch(patch)
    const changed = []
    for (const key of BOOLEAN_SETTING_KEYS) {
      if (key in clean) {
        this.savedKeys.add(key)
        if (this.state[key] !== clean[key]) {
          this.state[key] = clean[key]
          changed.push(key)
        }
      }
    }
    writeJsonAtomic(this.filePath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      settings: this.state,
    })
    return {
      settings: this.get(),
      changed,
    }
  }
}

/**
 * 过滤并校验布尔开关字段。
 *
 * @param {unknown} raw - 原始输入
 * @returns {Partial<typeof DEFAULT_RUNTIME_SETTINGS>} 合法的局部更新
 */
export function sanitizeSettingsPatch(raw) {
  if (!raw || typeof raw !== 'object') return {}
  const out = {}
  for (const key of BOOLEAN_SETTING_KEYS) {
    if (typeof raw[key] === 'boolean') {
      out[key] = raw[key]
    }
  }
  return out
}

/**
 * 会话外部 ID 绑定持久化仓库（`session-bindings.json`）。
 *
 * 记录 `dshSessionId -> { agySessionId?, codexThreadId?, cwd?, updatedAt }`，
 * 重启 DSH 后可通过 `session/load` 或 `thread/resume` 续接上下文。
 */
export class SessionBindingStore {
  /**
   * @param {{dataDir?: string, maxEntries?: number}} [options] - 选项
   */
  constructor(options = {}) {
    this.dataDir = resolvePluginDataDir(options.dataDir)
    this.filePath = join(this.dataDir, 'session-bindings.json')
    this.maxEntries = typeof options.maxEntries === 'number' && options.maxEntries > 0
      ? options.maxEntries
      : 500
    /** @type {Record<string, {agySessionId?: string, codexThreadId?: string, cwd?: string, updatedAt: string}>} */
    this.bindings = {}
    this.load()
  }

  /**
   * 从磁盘加载会话绑定映射。
   */
  load() {
    const parsed = readJsonSafe(this.filePath)
    const rawMap = parsed?.bindings && typeof parsed.bindings === 'object'
      ? parsed.bindings
      : (parsed && typeof parsed === 'object' && !('version' in parsed) ? parsed : {})
    const normalized = {}
    for (const [sessionId, entry] of Object.entries(rawMap)) {
      if (!sessionId || !entry || typeof entry !== 'object') continue
      const item = {}
      if (typeof entry.agySessionId === 'string' && entry.agySessionId.trim()) {
        item.agySessionId = entry.agySessionId.trim()
      }
      if (typeof entry.codexThreadId === 'string' && entry.codexThreadId.trim()) {
        item.codexThreadId = entry.codexThreadId.trim()
      }
      if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
        item.cwd = entry.cwd.trim()
      }
      if (!item.agySessionId && !item.codexThreadId) continue
      item.updatedAt = typeof entry.updatedAt === 'string' && entry.updatedAt
        ? entry.updatedAt
        : new Date().toISOString()
      normalized[sessionId] = item
    }
    this.bindings = normalized
  }

  /**
   * 原子写回绑定文件（自动按更新时间裁剪超出上限的旧条目）。
   */
  save() {
    const entries = Object.entries(this.bindings)
    if (entries.length > this.maxEntries) {
      entries.sort((a, b) => String(b[1].updatedAt ?? '').localeCompare(String(a[1].updatedAt ?? '')))
      this.bindings = Object.fromEntries(entries.slice(0, this.maxEntries))
    }
    writeJsonAtomic(this.filePath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      bindings: this.bindings,
    })
  }

  /**
   * 读取指定 DSH 会话的外部绑定。
   *
   * @param {string} dshSessionId - DSH 会话 ID
   * @returns {{agySessionId?: string, codexThreadId?: string, cwd?: string, updatedAt: string} | undefined} 绑定信息
   */
  get(dshSessionId) {
    if (typeof dshSessionId !== 'string' || !dshSessionId.trim()) return undefined
    const entry = this.bindings[dshSessionId.trim()]
    return entry ? { ...entry } : undefined
  }

  /**
   * 合并写入指定 DSH 会话的外部绑定并持久化。
   *
   * @param {string} dshSessionId - DSH 会话 ID
   * @param {{agySessionId?: string | null, codexThreadId?: string | null, cwd?: string}} patch - 变更字段
   * @returns {{agySessionId?: string, codexThreadId?: string, cwd?: string, updatedAt: string} | undefined} 更新后的绑定
   */
  set(dshSessionId, patch) {
    if (typeof dshSessionId !== 'string' || !dshSessionId.trim()) return undefined
    const key = dshSessionId.trim()
    const current = this.bindings[key] ? { ...this.bindings[key] } : {}
    if ('agySessionId' in patch) {
      if (typeof patch.agySessionId === 'string' && patch.agySessionId.trim()) {
        current.agySessionId = patch.agySessionId.trim()
      } else {
        delete current.agySessionId
      }
    }
    if ('codexThreadId' in patch) {
      if (typeof patch.codexThreadId === 'string' && patch.codexThreadId.trim()) {
        current.codexThreadId = patch.codexThreadId.trim()
      } else {
        delete current.codexThreadId
      }
    }
    if (typeof patch.cwd === 'string' && patch.cwd.trim()) {
      current.cwd = patch.cwd.trim()
    }
    if (!current.agySessionId && !current.codexThreadId) {
      delete this.bindings[key]
      this.save()
      return undefined
    }
    current.updatedAt = new Date().toISOString()
    this.bindings[key] = current
    this.save()
    return { ...current }
  }

  /**
   * 清除指定 DSH 会话的外部绑定。
   *
   * @param {string} dshSessionId - DSH 会话 ID
   * @returns {boolean} 是否确实删除了已有绑定
   */
  delete(dshSessionId) {
    if (typeof dshSessionId !== 'string' || !dshSessionId.trim()) return false
    const key = dshSessionId.trim()
    if (!(key in this.bindings)) return false
    delete this.bindings[key]
    this.save()
    return true
  }

  /**
   * 返回已持久化绑定的会话总数。
   *
   * @returns {number} 数量
   */
  count() {
    return Object.keys(this.bindings).length
  }
}
