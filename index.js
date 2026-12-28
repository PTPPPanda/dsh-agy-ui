/**
 * dsh-agy-ui —— Host 插件（三路模型感知条件路由层）。
 *
 * 职责：
 *   1. 保留 DSH 内置 `agent-loop` 启用状态，以三路模型感知条件路由层挂载到每个 Agent：
 *      - `agy` / Gemini 模型 → 本机 `agy acp --stdio` 单循环；
 *      - `codex` / ChatGPT Plus Codex 模型 → 本机 `codex app-server` 单循环；
 *      - DeepSeek、MiniMax 等其他模型 → 直接透传 DSH 原生 `agent-loop`，不拦截、不改写。
 *   2. 同一会话在三者之间切换时即时关闭旧外部驱动子进程，确保零残留进程占用。
 *   3. 通过 DSH `connection.rpc` 通道向 Client 暴露模型清单、运行时状态与统一实时额度
 *      （合并 Antigravity `agy usage --json` 与 ChatGPT Plus `codex app-server` `account/rateLimits/read`）。
 *
 * 凭证边界：本插件不读取、不复制任何 Antigravity 或 Codex 凭证文件；
 * 鉴权、模型访问、工具执行与额度查询全部由各自官方 CLI 子进程完成。
 */

import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { probeCliStatus, resolveAgyCommand } from './lib/cli.mjs'
import { listModels } from './lib/models.mjs'
import {
  fetchCodexModels,
  fetchCodexRateLimits,
  parseCodexRateLimits,
  resolveCodexCommand,
} from './lib/codex-driver.mjs'
import { runCodexReview } from './lib/codex-review.mjs'
import { installModelRouter } from './lib/router.mjs'
import { SessionBindingStore, SettingsStore } from './lib/storage.mjs'
import { DEFAULT_LOW_QUOTA_THRESHOLD, fetchUsage, UsageCache } from './lib/usage.mjs'
import { RPC_CHANNEL, SERVICE_KEY, createRpcHandler } from './lib/remote-spec.mjs'

export const name = 'dsh-agy-ui'

/** 插件依赖的服务：全部由 DSH 内置提供，缺失时插件保持未激活。 */
export const inject = [
  'agents',
  'sessions',
  'llm',
]

/** AGY 模型清单非空兜底，避免启动瞬间网络抖动导致下拉框缓存空列表。 */
const FALLBACK_AGY_MODELS = [
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
  { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', label: 'Gemini Hydrogen (Low)' },
  { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
]

/** Codex 模型清单非空兜底（源自本机 `codex app-server` `model/list` 实测结果）。 */
const FALLBACK_CODEX_MODELS = [
  { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol' },
  { id: 'gpt-6-astra', label: 'GPT-6-Astra' },
  { id: 'gpt-6-sol', label: 'GPT-6-Sol' },
  { id: 'gpt-6-luna', label: 'GPT-6-Luna' },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol' },
  { id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra' },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6-Luna' },
  { id: 'gpt-5.5', label: 'GPT-5.5' },
]

/**
 * 插件配置（使用 `@deepseek-ai/schemastery` 语法）。
 */
export const Config = z.object({
  /**
   * `agy` 可执行文件路径。留空时按当前操作系统常见路径与 PATH 自动探测。
   */
  agyPath: z.string().default(''),
  /**
   * `codex` 可执行文件路径。留空时自动解析本机全局 `@openai/codex` 路径或 PATH。
   */
  codexPath: z.string().default(''),
  /**
   * 可选初始默认值：是否启用 Gemini / Antigravity (agy) 引擎。
   * 留空且 settings.json 尚未保存时，自动根据本机是否安装 `agy` CLI 决定。
   */
  agyEnabled: z.boolean(),
  /**
   * 可选初始默认值：是否启用 ChatGPT Plus (Codex) 引擎。
   * 留空且 settings.json 尚未保存时，自动根据本机是否安装 `codex` CLI 决定。
   */
  codexEnabled: z.boolean(),
  /**
   * 是否启用 AGY + Codex 条件路由接管。
   * 设为 false 时所有模型全部交回 DSH 原生 agent-loop。
   */
  routingEnabled: z.boolean().default(true),
  /**
   * 默认 AGY 模型 ID。留空则使用会话选中的模型或 agy 自己的默认模型。
   */
  model: z.string(),
  /**
   * 是否自动批准 agy / codex 发出的权限请求。
   */
  autoApprove: z.boolean().default(true),
  /**
   * agy ACP 的日志文件路径。留空则不写日志。
   */
  logFile: z.string(),
  /**
   * 模型列表缓存的毫秒数。0 表示每次都重新拉取。
   */
  modelsCacheMs: z.natural().default(300000),
  /**
   * 实时额度缓存时长（毫秒），默认 60 秒。
   */
  usageCacheMs: z.natural().default(60000),
  /**
   * 后台定时刷新实时额度的间隔（毫秒），默认 60 秒；0 表示关闭后台定时轮询。
   */
  usagePollMs: z.natural().default(60000),
  /**
   * 低额度黄色预警阈值（0~1），默认 0.2（20%）。
   */
  lowQuotaThreshold: z.number().default(DEFAULT_LOW_QUOTA_THRESHOLD),
})

/**
 * 合并 AGY 与 Codex 的额度分组，输出统一的额度快照。
 *
 * @param {{agySnapshot?: object, codexGroup?: object, threshold: number, agyError?: string, codexError?: string, stale?: boolean}} input - 合并输入
 * @returns {object} 统一额度快照
 */
function mergeUsageSnapshots(input) {
  const { agySnapshot, codexGroup, threshold, agyError, codexError } = input
  const groups = []
  if (Array.isArray(agySnapshot?.groups)) {
    for (const group of agySnapshot.groups) {
      groups.push({
        ...group,
        source: group.source ?? 'agy',
      })
    }
  }
  if (codexGroup && Array.isArray(codexGroup.buckets) && codexGroup.buckets.length > 0) {
    groups.push({
      ...codexGroup,
      source: 'codex',
    })
  }

  const errors = [
    agyError ? `agy: ${agyError}` : '',
    codexError ? `codex: ${codexError}` : '',
  ].filter(Boolean)
  const combinedError = errors.length > 0 ? errors.join(' | ') : undefined

  if (groups.length === 0) {
    return {
      ready: false,
      stale: true,
      ...(combinedError ? { error: combinedError } : {}),
      threshold,
      hasLowQuota: false,
      lowCount: 0,
      description: '',
      groups: [],
    }
  }

  const allBuckets = groups.flatMap((group) => group.buckets ?? [])
  const minRemainingFraction = allBuckets.length > 0
    ? Math.min(...allBuckets.map((bucket) => bucket.remainingFraction))
    : 1
  const lowCount = allBuckets.filter((bucket) => bucket.low).length
  const fetchedAtCandidates = [agySnapshot?.fetchedAt, codexGroup?.fetchedAt]
    .filter((value) => typeof value === 'number' && Number.isFinite(value))
  const fetchedAt = fetchedAtCandidates.length > 0 ? Math.max(...fetchedAtCandidates) : Date.now()

  return {
    ready: true,
    fetchedAt,
    stale: Boolean(input.stale || combinedError),
    ...(combinedError ? { error: combinedError } : {}),
    threshold,
    hasLowQuota: lowCount > 0,
    lowCount,
    minRemainingFraction,
    minRemainingPercent: Math.round(minRemainingFraction * 100),
    description: typeof agySnapshot?.description === 'string' ? agySnapshot.description : '',
    groups,
  }
}

/**
 * agy + codex 运行时服务：管理两路模型清单、路由状态与统一实时额度缓存。
 */
export class AgyRuntime extends Service {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文
   * @param {ReturnType<typeof Config>} config - 已校验的配置
   */
  constructor(ctx, config) {
    super(ctx, SERVICE_KEY)
    this.config = config
    /** 探测本机 agy / codex CLI 安装状态与跨平台路径（零子进程、零凭证读取）。 */
    this.cliStatus = probeCliStatus({
      agyPath: config.agyPath,
      codexPath: config.codexPath,
    })
    /**
     * 首次初始化默认值：
     *   - 若 config 显式声明了布尔值则作为默认；
     *   - 否则按本机 CLI 安装情况自动探测：装了哪个默认开启哪个，没装的默认关闭。
     */
    const defaultAgyEnabled = typeof config.agyEnabled === 'boolean'
      ? config.agyEnabled
      : this.cliStatus.agy.installed
    const defaultCodexEnabled = typeof config.codexEnabled === 'boolean'
      ? config.codexEnabled
      : this.cliStatus.codex.installed
    /** 持久化运行时开关仓库（~/.dsh/plugin-data/dsh-agy-ui/settings.json）。 */
    this.settingsStore = new SettingsStore({
      defaults: {
        routingEnabled: config.routingEnabled ?? true,
        agyEnabled: defaultAgyEnabled,
        codexEnabled: defaultCodexEnabled,
      },
    })
    /** 持久化外部会话绑定仓库（~/.dsh/plugin-data/dsh-agy-ui/session-bindings.json）。 */
    this.bindingStore = new SessionBindingStore()
    /** 当前生效的 AGY 默认模型 ID；可由 RPC 的 select 端点切换。 */
    this.activeModel = config.model
    const initialSettings = this.settingsStore.get()
    /** 条件路由开关（统一控制 AGY + Codex 两路接管，与持久化 settingsStore 同步）。 */
    this.routingEnabled = initialSettings.routingEnabled
    /** AGY / Gemini 独立引擎开关。 */
    this.agyEnabled = initialSettings.agyEnabled
    /** Codex / ChatGPT Plus 独立引擎开关。 */
    this.codexEnabled = initialSettings.codexEnabled
    /** 动态适配器同步回调（由 apply() 注入）。 */
    this.syncAdapters = undefined
    /** @type {{activeDriverCount: () => number, activeDriverBreakdown?: () => {total: number, agy: number, codex: number}, closeAllDrivers?: () => Promise<number>, closeDriversByBackend?: (backend: 'agy' | 'codex') => Promise<number>, resetSessionBinding?: (sessionId: string) => Promise<object>, getActiveCodexDriver?: () => import('./lib/codex-driver.mjs').CodexDriver | undefined} | undefined} */
    this.router = undefined
    /** @type {Array<{id: string, label: string}> | undefined} */
    this.cachedModels = undefined
    /** @type {number} */
    this.cachedAt = 0
    /** @type {Promise<Array<{id: string, label: string}>> | undefined} */
    this.pending = undefined
    /** @type {Array<{id: string, label: string}> | undefined} */
    this.cachedCodexModels = undefined
    /** @type {number} */
    this.codexModelsCachedAt = 0
    /** @type {Promise<Array<{id: string, label: string}>> | undefined} */
    this.codexModelsPending = undefined
    this.agyUsage = new UsageCache(config.usageCacheMs)
    this.codexUsage = new UsageCache(config.usageCacheMs)
  }

  /**
   * 刷新本机 CLI 安装探测状态。
   *
   * @returns {{agy: {installed: boolean, path: string}, codex: {installed: boolean, path: string}}} 最新探测结果
   */
  refreshCliStatus() {
    this.cliStatus = probeCliStatus({
      agyPath: this.config.agyPath,
      codexPath: this.config.codexPath,
    })
    return this.cliStatus
  }

  /**
   * 返回解析后的 `agy` 可执行路径。
   *
   * @returns {string} 可执行路径或命令名
   */
  resolvedAgyPath() {
    return this.cliStatus?.agy?.path || resolveAgyCommand(this.config.agyPath)
  }

  /**
   * 返回解析后的 `codex` 可执行路径。
   *
   * @returns {string} 可执行路径或命令名
   */
  resolvedCodexPath() {
    return this.cliStatus?.codex?.path || resolveCodexCommand(this.config.codexPath)
  }

  /**
   * 当前是否启用了 Antigravity (agy) 引擎。
   *
   * @returns {boolean} 是否启用
   */
  isAgyEnabled() {
    return this.getSettings().agyEnabled !== false
  }

  /**
   * 当前是否启用了 ChatGPT Plus (Codex) 引擎。
   *
   * @returns {boolean} 是否启用
   */
  isCodexEnabled() {
    return this.getSettings().codexEnabled !== false
  }

  /**
   * 返回已知 Codex 模型 ID 集合（已拉取缓存 + 兜底清单，供路由快速判定）。
   *
   * @returns {string[]} 模型 ID 列表
   */
  knownCodexModelIds() {
    const ids = new Set(FALLBACK_CODEX_MODELS.map((m) => m.id))
    for (const item of this.cachedCodexModels ?? []) {
      if (item?.id) ids.add(item.id)
    }
    return [...ids]
  }

  /**
   * 返回 AGY 可用模型清单，带进程内缓存。
   *
   * @param {{force?: boolean}} [options] - 选项
   * @returns {Promise<Array<{id: string, label: string}>>} 模型清单
   */
  async models(options = {}) {
    if (!this.isAgyEnabled()) return []
    const cli = this.cliStatus?.agy?.installed ? this.cliStatus.agy : this.refreshCliStatus().agy
    if (!cli.installed) return []
    const ttl = this.config.modelsCacheMs
    const fresh = this.cachedModels !== undefined && Date.now() - this.cachedAt < ttl
    if (!options.force && fresh) return this.cachedModels
    if (this.pending) return this.pending

    this.pending = listModels({ command: this.resolvedAgyPath() })
      .then((models) => {
        this.cachedModels = models
        this.cachedAt = Date.now()
        return models
      })
      .finally(() => {
        this.pending = undefined
      })
    return this.pending
  }

  /**
   * 返回 Codex 可用模型清单，带进程内缓存；优先复用活跃 CodexDriver，否则短查询后立即关闭进程。
   *
   * @param {{force?: boolean}} [options] - 选项
   * @returns {Promise<Array<{id: string, label: string}>>} 模型清单
   */
  async codexModels(options = {}) {
    if (!this.isCodexEnabled()) return []
    const cli = this.cliStatus?.codex?.installed ? this.cliStatus.codex : this.refreshCliStatus().codex
    if (!cli.installed) return []
    const ttl = this.config.modelsCacheMs
    const fresh = this.cachedCodexModels !== undefined && Date.now() - this.codexModelsCachedAt < ttl
    if (!options.force && fresh) return this.cachedCodexModels
    if (this.codexModelsPending) return this.codexModelsPending

    const codexCmd = this.resolvedCodexPath()
    const activeCodex = this.router?.getActiveCodexDriver?.()
    const query = activeCodex
      ? activeCodex.listModels().catch(() => fetchCodexModels({ command: codexCmd }))
      : fetchCodexModels({ command: codexCmd })

    this.codexModelsPending = query
      .then((models) => {
        if (Array.isArray(models) && models.length > 0) {
          this.cachedCodexModels = models
          this.codexModelsCachedAt = Date.now()
        }
        return this.cachedCodexModels ?? FALLBACK_CODEX_MODELS
      })
      .finally(() => {
        this.codexModelsPending = undefined
      })
    return this.codexModelsPending
  }

  /**
   * 直接写入来自 `codex app-server` 的 `account/rateLimits/updated` 实时推送。
   *
   * @param {unknown} payload - 原始推送载荷
   */
  ingestCodexRateLimits(payload) {
    if (!this.isCodexEnabled()) return
    const threshold = this.config.lowQuotaThreshold ?? DEFAULT_LOW_QUOTA_THRESHOLD
    try {
      const group = parseCodexRateLimits(payload, { threshold, fetchedAt: Date.now() })
      this.codexUsage.update(group)
    } catch {
      // 推送结构不含有效窗口时忽略，保留上次快照。
    }
  }

  refreshAgyUsage({ force = false, threshold }) {
    if (!this.isAgyEnabled()) return Promise.resolve()
    if (!this.cliStatus?.agy?.installed) return Promise.resolve()
    return this.agyUsage.refresh(force, () => fetchUsage({
      command: this.resolvedAgyPath(),
      threshold,
      timeoutMs: 20_000,
      retries: 0,
    }))
  }

  async refreshCodexUsage({ force = false, threshold }) {
    if (!this.isCodexEnabled()) return
    if (!this.cliStatus?.codex?.installed) return
    return this.codexUsage.refresh(force, async () => {
      const activeCodex = this.router?.getActiveCodexDriver?.()
      if (!activeCodex) {
        return fetchCodexRateLimits({ command: this.resolvedCodexPath(), threshold })
      }
      const raw = await activeCodex.readRateLimits()
      return parseCodexRateLimits(raw, { threshold })
    })
  }

  /**
   * RPC 端点：列出 agy 提供的可用模型。
   *
   * @returns {Promise<Array<{id: string, label: string}>>} 模型清单
   */
  async remoteModels() {
    return this.models()
  }

  /**
   * 返回当前生效的持久化功能开关快照。
   *
   * @returns {object} 功能开关对象
   */
  getSettings() {
    const current = this.settingsStore.get()
    this.routingEnabled = current.routingEnabled
    this.agyEnabled = current.agyEnabled
    this.codexEnabled = current.codexEnabled
    return current
  }

  /**
   * 返回当前活跃外部子进程细分计数。
   *
   * @returns {{total: number, agy: number, codex: number}} 计数明细
   */
  driverBreakdown() {
    if (typeof this.router?.activeDriverBreakdown === 'function') {
      return this.router.activeDriverBreakdown()
    }
    const total = this.router?.activeDriverCount?.() ?? 0
    return { total, agy: total, codex: 0 }
  }

  /**
   * 解析某个会话或当前工作区的工作目录。
   *
   * @param {{cwd?: string, sessionId?: string}} [request] - 请求参数
   * @returns {string} 绝对路径
   */
  resolveWorkspaceCwd(request = {}) {
    if (typeof request?.cwd === 'string' && request.cwd.trim()) {
      return request.cwd.trim()
    }
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.trim() : ''
    if (sessionId) {
      const session = this.ctx?.sessions?.get?.(sessionId)
      const fromSession = session?.header?.meta?.cwd ?? session?.header?.cwd
      if (typeof fromSession === 'string' && fromSession.trim()) return fromSession.trim()
      const fromBinding = this.bindingStore.get(sessionId)?.cwd
      if (typeof fromBinding === 'string' && fromBinding.trim()) return fromBinding.trim()
    }
    const sessions = this.ctx?.sessions?.list?.()
    if (Array.isArray(sessions) && sessions.length > 0) {
      for (let i = sessions.length - 1; i >= 0; i -= 1) {
        const cwd = sessions[i]?.header?.meta?.cwd ?? sessions[i]?.header?.cwd
        if (typeof cwd === 'string' && cwd.trim()) return cwd.trim()
      }
    }
    return process.cwd()
  }

  /**
   * RPC 端点：读取运行时与三路条件路由状态。
   *
   * @returns {object} 状态
   */
  remoteStatus() {
    const settings = this.getSettings()
    const drivers = this.driverBreakdown()
    return {
      ready: this.cachedModels !== undefined || this.cachedCodexModels !== undefined,
      routingEnabled: settings.routingEnabled,
      agyEnabled: settings.agyEnabled,
      codexEnabled: settings.codexEnabled,
      activeDrivers: drivers.total,
      drivers,
      settings,
      cliStatus: this.cliStatus,
      bindingsCount: this.bindingStore.count(),
      model: this.activeModel,
      modelCount: this.cachedModels?.length ?? 0,
      models: settings.agyEnabled ? (this.cachedModels ?? []) : [],
      codexModelCount: this.cachedCodexModels?.length ?? FALLBACK_CODEX_MODELS.length,
      codexModels: settings.codexEnabled ? (this.cachedCodexModels ?? FALLBACK_CODEX_MODELS) : [],
    }
  }

  /**
   * RPC 端点：读取持久化功能开关。
   *
   * @returns {object} 开关快照与子进程计数
   */
  remoteSettings() {
    const settings = this.getSettings()
    return {
      settings,
      agyEnabled: settings.agyEnabled,
      codexEnabled: settings.codexEnabled,
      drivers: this.driverBreakdown(),
      bindingsCount: this.bindingStore.count(),
      cliStatus: this.cliStatus,
    }
  }

  /**
   * RPC 端点：实时更新并持久化一个或多个功能开关。
   * - `routingEnabled` 设为 `false` 时，立即关闭并释放所有外部子进程；
   * - `agyEnabled` / `codexEnabled` 切换时，立即动态增删对应 LLM 适配器（免重启）、
   *   关闭被停用引擎的活跃子进程，并刷新模型目录。
   *
   * @param {Record<string, unknown>} request - 开关增量
   * @returns {Promise<object>} 更新后的状态
   */
  async remoteUpdateSettings(request) {
    const { settings, changed } = this.settingsStore.update(request)
    this.routingEnabled = settings.routingEnabled
    this.agyEnabled = settings.agyEnabled
    this.codexEnabled = settings.codexEnabled

    // 若重新开启了某个引擎，重新探测本机 CLI（便于用户刚安装完免重启生效）。
    if (changed.includes('agyEnabled') && settings.agyEnabled) {
      this.refreshCliStatus()
      this.agyUsage.error = undefined
      this.agyUsage.failures = 0
      this.agyUsage.nextRefreshAt = 0
    }
    if (changed.includes('codexEnabled') && settings.codexEnabled) {
      this.refreshCliStatus()
      this.codexUsage.error = undefined
      this.codexUsage.failures = 0
      this.codexUsage.nextRefreshAt = 0
    }

    let releasedDrivers = 0
    if (settings.routingEnabled === false && typeof this.router?.closeAllDrivers === 'function') {
      releasedDrivers = await this.router.closeAllDrivers()
    } else {
      if (changed.includes('agyEnabled') && settings.agyEnabled === false) {
        this.agyUsage.error = undefined
        if (typeof this.router?.closeDriversByBackend === 'function') {
          releasedDrivers += await this.router.closeDriversByBackend('agy')
        }
      }
      if (changed.includes('codexEnabled') && settings.codexEnabled === false) {
        this.codexUsage.error = undefined
        if (typeof this.router?.closeDriversByBackend === 'function') {
          releasedDrivers += await this.router.closeDriversByBackend('codex')
        }
      }
    }

    // 即时同步 LLM 提供方适配器注册/注销（触发 DSH 右下角模型下拉框实时增减）。
    if (changed.includes('agyEnabled') || changed.includes('codexEnabled')) {
      this.syncAdapters?.()
      const threshold = this.config.lowQuotaThreshold ?? DEFAULT_LOW_QUOTA_THRESHOLD
      if (changed.includes('agyEnabled') && settings.agyEnabled && this.cliStatus?.agy?.installed) {
        this.models({ force: true })
          .then(() => { this.ctx?.llm?.emitAdaptersUpdated?.() })
          .catch(() => {})
        this.refreshAgyUsage({ force: true, threshold }).catch(() => {})
      }
      if (changed.includes('codexEnabled') && settings.codexEnabled && this.cliStatus?.codex?.installed) {
        this.codexModels({ force: true })
          .then(() => { this.ctx?.llm?.emitAdaptersUpdated?.() })
          .catch(() => {})
        this.refreshCodexUsage({ force: true, threshold }).catch(() => {})
      }
    }

    return {
      settings,
      agyEnabled: settings.agyEnabled,
      codexEnabled: settings.codexEnabled,
      changed,
      releasedDrivers,
      drivers: this.driverBreakdown(),
      bindingsCount: this.bindingStore.count(),
      cliStatus: this.cliStatus,
    }
  }

  /**
   * RPC 端点：清除指定会话的外部绑定并关闭其活跃外部子进程。
   *
   * @param {{sessionId?: string}} request - 目标会话 ID
   * @returns {Promise<object>} 重置结果
   */
  async remoteResetBinding(request) {
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.trim() : ''
    if (!sessionId) {
      throw new Error('reset-binding requires a sessionId')
    }
    const result = this.router?.resetSessionBinding
      ? await this.router.resetSessionBinding(sessionId)
      : {
          sessionId,
          hadBinding: this.bindingStore.delete(sessionId),
          closedDriver: false,
        }
    return {
      ...result,
      bindingsCount: this.bindingStore.count(),
      drivers: this.driverBreakdown(),
    }
  }

  /**
   * RPC 端点：调用官方 `codex review` 对当前工作区未提交的 Git 改动进行非交互式代码审查。
   *
   * @param {{cwd?: string, sessionId?: string, timeoutMs?: number}} [request] - 审查参数
   * @returns {Promise<object>} 结构化审查报告
   */
  async remoteCodexReview(request = {}) {
    if (!this.isCodexEnabled()) {
      return {
        status: 'error',
        cwd: this.resolveWorkspaceCwd(request),
        summary: 'Codex 功能当前未启用。',
        report: '',
        changedFiles: [],
        durationMs: 0,
        ultrafast: false,
      }
    }
    const cli = this.cliStatus?.codex?.installed ? this.cliStatus.codex : this.refreshCliStatus().codex
    if (!cli.installed) {
      return {
        status: 'error',
        cwd: this.resolveWorkspaceCwd(request),
        summary: '未检测到 codex CLI，请先运行 npm i -g @openai/codex && codex login。',
        report: '',
        changedFiles: [],
        durationMs: 0,
        ultrafast: false,
      }
    }
    const cwd = this.resolveWorkspaceCwd(request)
    const settings = this.getSettings()
    const defaultCodexModel = this.cachedCodexModels?.find((m) => m?.isDefault)?.id
      ?? this.cachedCodexModels?.[0]?.id
      ?? FALLBACK_CODEX_MODELS[0]?.id
    return runCodexReview({
      cwd,
      command: this.resolvedCodexPath(),
      model: defaultCodexModel,
      ultrafast: Boolean(settings.codexUltrafast),
      timeoutMs: typeof request?.timeoutMs === 'number' ? request.timeoutMs : undefined,
    })
  }

  /**
   * RPC 端点：切换默认模型。
   *
   * @param {{model: string}} request - 目标模型 ID
   * @returns {{model: string}} 切换后的模型 ID
   */
  remoteSelect(request) {
    const model = typeof request?.model === 'string' ? request.model : undefined
    if (!model) throw new Error('agy.select requires a model id')
    this.activeModel = model
    return { model }
  }

  /**
   * 返回 AGY + Codex 合并后的统一实时额度快照，带 60 秒内存缓存与并发去重。
   *
   * @param {{force?: boolean}} [options] - 选项
   * @returns {Promise<object>} 统一额度快照
   */
  async usage(options = {}) {
    const force = Boolean(options.force)
    const threshold = this.config.lowQuotaThreshold ?? DEFAULT_LOW_QUOTA_THRESHOLD
    const agyOn = this.isAgyEnabled()
    const codexOn = this.isCodexEnabled()
    const agyInstalled = Boolean(this.cliStatus?.agy?.installed)
    const codexInstalled = Boolean(this.cliStatus?.codex?.installed)

    const tasks = []
    if (agyOn && agyInstalled) tasks.push(this.refreshAgyUsage({ force, threshold }))
    if (codexOn && codexInstalled) tasks.push(this.refreshCodexUsage({ force, threshold }))
    if (tasks.length > 0) await Promise.all(tasks)

    return mergeUsageSnapshots({
      agySnapshot: agyOn && agyInstalled ? this.agyUsage.value : undefined,
      codexGroup: codexOn && codexInstalled ? this.codexUsage.value : undefined,
      threshold,
      agyError: agyOn && agyInstalled ? this.agyUsage.error : undefined,
      codexError: codexOn && codexInstalled ? this.codexUsage.error : undefined,
    })
  }

  /**
   * RPC 端点：读取统一实时额度快照（走 60 秒缓存）。
   *
   * @returns {Promise<object>} 额度快照
   */
  async remoteUsage() {
    return this.usage({ force: false })
  }

  /**
   * RPC 端点：强制同步刷新 AGY 与 Codex 两侧实时额度快照。
   *
   * @returns {Promise<object>} 额度快照
   */
  async remoteRefreshUsage() {
    return this.usage({ force: true })
  }
}

/**
 * 安全读取可选 Cordis 服务。
 *
 * @param {object} targetCtx - Cordis 上下文
 * @param {string} serviceName - 服务名
 * @returns {unknown} 服务实例或 undefined
 */
function getOptionalService(targetCtx, serviceName) {
  try {
    return targetCtx?.get?.(serviceName) ?? targetCtx?.[serviceName]
  } catch {
    return undefined
  }
}

/**
 * 插件入口。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文
 * @param {ReturnType<typeof Config>} config - 已校验的配置
 */
export async function apply(ctx, config) {
  const runtime = new AgyRuntime(ctx, config)

  // 注册 Host ↔ Client RPC 通道，供 Web UI 查询模型、路由状态与统一实时额度。
  const mountRpc = (targetCtx) => {
    const webServer = getOptionalService(targetCtx, 'webServer')
    const scopeCtx = webServer !== undefined && typeof targetCtx.extend === 'function'
      ? targetCtx.extend({ webServer })
      : targetCtx
    const conn = getOptionalService(scopeCtx, 'connection')
    if (!conn?.rpc || typeof conn.rpc.handle !== 'function') return
    const disposeRpc = conn.rpc.handle(RPC_CHANNEL, createRpcHandler(runtime), { authority: 'loopback' })
    targetCtx.effect(() => () => {
      disposeRpc?.()
    }, 'dsh-agy-ui.rpc')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection', 'webServer'], (subCtx) => {
      mountRpc(subCtx)
    })
  } else {
    mountRpc(ctx)
  }

  // 注册三路模型感知条件路由层：保留原生 agent-loop，AGY 走 agy acp，Codex 走 codex app-server。
  const router = installModelRouter({
    ctx,
    runtime,
    getSettings: () => runtime.getSettings(),
    bindingStore: runtime.bindingStore,
    isEnabled: () => runtime.getSettings().routingEnabled !== false,
    isAgyEnabled: () => runtime.isAgyEnabled(),
    isCodexEnabled: () => runtime.isCodexEnabled(),
    cwdFor: (sessionId) => {
      const session = ctx.sessions?.get?.(sessionId)
      return session?.header?.meta?.cwd ?? session?.header?.cwd ?? process.cwd()
    },
    onCodexRateLimits: (payload) => {
      runtime.ingestCodexRateLimits(payload)
    },
    onTurnEnd: (backend) => {
      const threshold = config.lowQuotaThreshold ?? DEFAULT_LOW_QUOTA_THRESHOLD
      if (backend === 'codex') {
        runtime.refreshCodexUsage({ force: false, threshold }).catch(() => {})
      } else {
        runtime.refreshAgyUsage({ force: false, threshold }).catch(() => {})
      }
    },
  })
  runtime.router = router
  ctx.effect(() => () => router.dispose(), 'dsh-agy-ui.modelRouter()')

  // 1. 定义 Antigravity (agy) 模型提供方适配器
  const resolveAgyModels = async () => {
    const live = await runtime.models().catch(() => undefined)
    return Array.isArray(live) && live.length > 0 ? live : FALLBACK_AGY_MODELS
  }
  const agyLlmAdapter = {
    providerInfo(provider) {
      return { id: provider, name: 'Antigravity (agy)' }
    },
    providerRetryPolicy() {
      return undefined
    },
    async listModels(provider) {
      const models = await resolveAgyModels()
      return models.map((m) => ({
        provider,
        id: m.id,
        name: m.label || m.id,
        inputModalities: ['text', 'image'],
      }))
    },
    async resolveModel(provider, model) {
      const models = await resolveAgyModels()
      const found = models.find((m) => m.id === model)
      return {
        provider,
        id: model,
        name: found?.label || model,
        inputModalities: ['text', 'image'],
      }
    },
    stream() {
      throw new Error('agy provider requires dsh-agy-ui conditional ACP routing to be enabled')
    },
  }

  // 2. 定义 ChatGPT Plus (Codex) 模型提供方适配器
  const resolveCodexModels = async () => {
    const live = await runtime.codexModels().catch(() => undefined)
    return Array.isArray(live) && live.length > 0 ? live : FALLBACK_CODEX_MODELS
  }
  const codexLlmAdapter = {
    providerInfo(provider) {
      return { id: provider, name: 'ChatGPT Plus (Codex)' }
    },
    providerRetryPolicy() {
      return undefined
    },
    async listModels(provider) {
      const models = await resolveCodexModels()
      return models.map((m) => ({
        provider,
        id: m.id,
        name: m.label || m.id,
        inputModalities: ['text', 'image'],
      }))
    },
    async resolveModel(provider, model) {
      const models = await resolveCodexModels()
      const found = models.find((m) => m.id === model)
      return {
        provider,
        id: model,
        name: found?.label || model,
        inputModalities: ['text', 'image'],
      }
    },
    stream() {
      throw new Error('codex provider requires dsh-agy-ui conditional Codex routing to be enabled')
    },
  }

  // 动态按开关状态注册/注销两个引擎的 LLM 适配器，实时触发 DSH 模型下拉框刷新。
  /** @type {(() => void) | null} */
  let disposeAgyAdapter = null
  /** @type {(() => void) | null} */
  let disposeCodexAdapter = null

  const syncAdapters = () => {
    let topologyChanged = false
    const wantAgy = runtime.isAgyEnabled()
    const wantCodex = runtime.isCodexEnabled()

    if (wantAgy && !disposeAgyAdapter) {
      const handle = ctx.llm.registerAdapter(['agy'], agyLlmAdapter)
      disposeAgyAdapter = typeof handle === 'function' ? handle : () => {}
      topologyChanged = true
    } else if (!wantAgy && disposeAgyAdapter) {
      const dispose = disposeAgyAdapter
      disposeAgyAdapter = null
      dispose()
      topologyChanged = true
    }

    if (wantCodex && !disposeCodexAdapter) {
      const handle = ctx.llm.registerAdapter(['codex'], codexLlmAdapter)
      disposeCodexAdapter = typeof handle === 'function' ? handle : () => {}
      topologyChanged = true
    } else if (!wantCodex && disposeCodexAdapter) {
      const dispose = disposeCodexAdapter
      disposeCodexAdapter = null
      dispose()
      topologyChanged = true
    }

    if (topologyChanged) {
      ctx.llm?.emitAdaptersUpdated?.()
    }
  }

  runtime.syncAdapters = syncAdapters
  syncAdapters()
  ctx.effect(() => () => {
    if (disposeAgyAdapter) {
      disposeAgyAdapter()
      disposeAgyAdapter = null
    }
    if (disposeCodexAdapter) {
      disposeCodexAdapter()
      disposeCodexAdapter = null
    }
  }, 'dsh-agy-ui.llmAdapters()')

  // 预热模型清单与统一实时额度，并启动后台定时刷新。
  ctx.effect(() => {
    if (runtime.isAgyEnabled() && runtime.cliStatus?.agy?.installed) {
      runtime.models()
        .then(() => { ctx.llm?.emitAdaptersUpdated?.() })
        .catch(() => {})
    }
    if (runtime.isCodexEnabled() && runtime.cliStatus?.codex?.installed) {
      runtime.codexModels()
        .then(() => { ctx.llm?.emitAdaptersUpdated?.() })
        .catch(() => {})
    }
    const pollMs = config.usagePollMs ?? 60_000
    let stopped = false
    let timer
    const poll = async () => {
      await runtime.usage().catch(() => {})
      if (stopped || pollMs <= 0) return
      timer = setTimeout(poll, Math.min(pollMs, 2_147_483_647))
      timer.unref?.()
    }
    void poll()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, 'dsh-agy-ui.backgroundRefresh()')

  ctx.logger.info(
    `dsh-agy-ui: 三路模型感知条件路由层已就绪（routingEnabled=${runtime.routingEnabled}, agyEnabled=${runtime.isAgyEnabled()}, codexEnabled=${runtime.isCodexEnabled()}，原生 agent-loop 保持启用），agy=${runtime.resolvedAgyPath()} (installed=${runtime.cliStatus.agy.installed})，codex=${runtime.resolvedCodexPath()} (installed=${runtime.cliStatus.codex.installed})`,
  )
}
