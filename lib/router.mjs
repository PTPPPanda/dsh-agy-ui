/**
 * 模型感知三路条件路由层：保留 DSH 原生 agent-loop，按当前会话模型选择条件分发：
 *   - 命中 `agy` / Gemini 模型 → 走 `AcpDriver`（本机 `agy acp --stdio`）单循环；
 *   - 命中 `codex` / ChatGPT Plus Codex 模型 → 走 `CodexDriver`（本机 `codex app-server`）单循环；
 *   - 其他模型（DeepSeek、MiniMax 等）→ 直接透传原生 `agent-loop`，不拦截、不改写、不拉起任何外部进程。
 *
 * 设计要点：
 *   1. 不替换 `ctx.agents.setFactory`，与内置 `@deepseek-ai/dsh-agent-loop` 和平共存。
 *   2. 监听 `agent/created`（并补挂已存活的 Agent），包装每个 `ReactLoopAgent` 实例的 `turn()`。
 *   3. 监听 `session/event` 的 `model/selection`：同一会话在 `agy` ↔ `codex` ↔ 原生三者之间切换时，
 *      立即关闭旧的外部驱动子进程，确保同一会话最多只有一个外部子进程，切回原生后零残留进程。
 *   4. 凭证边界：本模块不读取、不复制任何 Antigravity 或 Codex 凭证文件；鉴权与工具执行全部由各自子进程完成。
 */

import { randomUUID } from 'node:crypto'
import { AcpDriver } from './driver.mjs'
import { CodexDriver } from './codex-driver.mjs'
import { extractPresentedFiles } from './deliverables.mjs'
import { buildAgyPromptBlocks, buildCodexTurnInput, extractUserPayload } from './media.mjs'
import { readMnemonSnapshot } from './mnemon.mjs'
import { mapToAgyPermissionPolicy, mapToCodexPermissionPolicy, readDshPermissionState } from './permissions.mjs'
import { DEFAULT_RUNTIME_SETTINGS } from './storage.mjs'

/**
 * 与 `@deepseek-ai/dsh-llm` `AssistantStreamAccumulator` 形状完全一致的轻量零依赖累积器：
 * 把同类型、同 block 索引的相邻 `text-delta` / `reasoning-delta` 压缩为
 * `{ type: 'text-chunks' | 'reasoning-chunks', time0, index, dt, texts }` 持久化记录。
 */
class CompactStreamAccumulator {
  constructor() {
    /** @type {Array<object>} */
    this.records = []
  }

  /**
   * @param {{time: number, chunk: {type: string, index: number, text: string}}} value
   */
  push(value) {
    const { time, chunk } = value
    if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta') {
      this.records.push({ type: 'chunk', time, chunk })
      return
    }
    const type = chunk.type === 'text-delta' ? 'text-chunks' : 'reasoning-chunks'
    const previous = this.records.at(-1)
    if (previous && previous.type === type && previous.index === chunk.index) {
      const gap = time - previous.lastTime
      if (Number.isSafeInteger(gap)) {
        previous.dt.push(gap)
        previous.texts.push(chunk.text)
        previous.lastTime = time
        return
      }
    }
    this.records.push({
      type,
      time0: time,
      index: chunk.index,
      dt: [],
      texts: [chunk.text],
      lastTime: time,
    })
  }

  snapshot() {
    return this.records.map((record) => {
      if (record.type === 'chunk') return { ...record }
      const { lastTime: _lastTime, ...durable } = record
      return {
        ...durable,
        dt: [...durable.dt],
        texts: [...durable.texts],
      }
    })
  }
}

/**
 * 判断一次模型选择是否应路由到 AGY ACP。
 *
 * 命中条件（满足任意一条即返回 true）：
 *   1. `provider` 为 `agy`，或包含 `antigravity` / `agy` / `gemini`（忽略大小写）。
 *   2. `model` 包含 `gemini` / `antigravity` / `agy`（忽略大小写）。
 *   3. `model` 命中 `agy models` 返回的已知模型列表（精确或忽略大小写匹配）。
 *
 * 其他模型（DeepSeek、MiniMax 等）一律返回 false，交回 DSH 原生 agent-loop。
 *
 * @param {{provider?: string, model?: string} | undefined | null} selection - 当前会话模型选择
 * @param {Iterable<string>} [knownAgyModels] - `agy models` 返回的已知模型 ID 集合
 * @returns {boolean} 是否路由到 AGY
 */
export function isAgyRoutedModel(selection, knownAgyModels) {
  if (!selection || typeof selection !== 'object') return false
  const rawProvider = typeof selection.provider === 'string' ? selection.provider.trim() : ''
  const rawModel = typeof selection.model === 'string' ? selection.model.trim() : ''
  if (!rawProvider && !rawModel) return false

  const provider = rawProvider.toLowerCase()
  const model = rawModel.toLowerCase()

  if (
    provider === 'agy'
    || provider.includes('antigravity')
    || provider.includes('agy')
    || provider.includes('gemini')
  ) {
    return true
  }

  if (
    model.includes('gemini')
    || model.includes('antigravity')
    || model.includes('agy')
  ) {
    return true
  }

  if (knownAgyModels) {
    for (const candidate of knownAgyModels) {
      if (typeof candidate !== 'string' || !candidate) continue
      if (candidate === rawModel || candidate.toLowerCase() === model) return true
    }
  }

  return false
}

/**
 * 判断一次模型选择是否应路由到 Codex App Server（ChatGPT Plus 订阅）。
 *
 * 命中条件（满足任意一条即返回 true）：
 *   1. `provider` 为 `codex` 或包含 `codex`（忽略大小写）。
 *   2. `provider` 非 `agy` 且 `model` 命中 Codex 已知模型清单（精确或忽略大小写匹配）。
 *
 * @param {{provider?: string, model?: string} | undefined | null} selection - 当前会话模型选择
 * @param {Iterable<string>} [knownCodexModels] - Codex 已知模型 ID 集合
 * @returns {boolean} 是否路由到 Codex
 */
export function isCodexRoutedModel(selection, knownCodexModels) {
  if (!selection || typeof selection !== 'object') return false
  const rawProvider = typeof selection.provider === 'string' ? selection.provider.trim() : ''
  const rawModel = typeof selection.model === 'string' ? selection.model.trim() : ''
  if (!rawProvider && !rawModel) return false

  const provider = rawProvider.toLowerCase()
  const model = rawModel.toLowerCase()

  if (provider === 'codex' || provider.includes('codex')) {
    return true
  }

  // 明确归属 agy 的模型不交给 codex。
  if (
    provider === 'agy'
    || provider.includes('antigravity')
    || provider.includes('agy')
    || provider.includes('gemini')
  ) {
    return false
  }

  if (knownCodexModels && rawModel) {
    for (const candidate of knownCodexModels) {
      if (typeof candidate !== 'string' || !candidate) continue
      if (candidate === rawModel || candidate.toLowerCase() === model) return true
    }
  }

  return false
}

/**
 * 三路条件路由判定：返回 `'agy' | 'codex' | 'native'`。
 *
 * @param {{provider?: string, model?: string} | undefined | null} selection - 当前会话模型选择
 * @param {{knownAgyModels?: Iterable<string>, knownCodexModels?: Iterable<string>, agyEnabled?: boolean, codexEnabled?: boolean}} [options] - 判定上下文
 * @returns {'agy' | 'codex' | 'native'} 目标后端
 */
export function resolveRouteBackend(selection, options = {}) {
  if (!selection || typeof selection !== 'object') return 'native'
  const agyEnabled = options.agyEnabled !== false
  const codexEnabled = options.codexEnabled !== false
  if (codexEnabled && isCodexRoutedModel(selection, options.knownCodexModels)) {
    return 'codex'
  }
  if (agyEnabled && isAgyRoutedModel(selection, options.knownAgyModels)) {
    return 'agy'
  }
  return 'native'
}

/**
 * 安装模型感知三路条件路由层到 DSH Host 上下文。
 *
 * @param {object} options - 路由选项
 * @param {object} options.ctx - 插件 Cordis 上下文
 * @param {object} options.runtime - AgyRuntime 实例（提供已缓存模型列表、配置与额度刷新）
 * @param {() => boolean} [options.isEnabled] - 动态检查条件接管是否启用（默认 true）
 * @param {() => boolean} [options.isCodexEnabled] - 动态检查 Codex 路由是否启用（默认 true）
 * @param {(sessionId: string, agent: object) => string} [options.cwdFor] - 解析会话工作目录
 * @param {(options: object) => AcpDriver} [options.createDriver] - 自定义 AGY 驱动器工厂（测试用）
 * @param {(options: object) => CodexDriver} [options.createCodexDriver] - 自定义 Codex 驱动器工厂（测试用）
 * @param {(backend: 'agy' | 'codex') => void} [options.onTurnEnd] - 外部回合结束回调（如刷新实时额度）
 * @param {(payload: unknown) => void} [options.onCodexRateLimits] - Codex 推送实时额度回调
 * @returns {{dispose: () => Promise<void>, activeDriverCount: () => number, hasDriver: (sessionId: string) => boolean, getDriverBackend: (sessionId: string) => 'agy' | 'codex' | undefined, getActiveCodexDriver: () => CodexDriver | undefined}} 路由控制器
 */
export function installModelRouter(options) {
  const { ctx, runtime } = options
  const getSettings = options.getSettings ?? (() => runtime?.getSettings?.() ?? {
    ...DEFAULT_RUNTIME_SETTINGS,
    routingEnabled: runtime?.routingEnabled !== false,
  })
  const isEnabled = options.isEnabled ?? (() => getSettings().routingEnabled !== false)
  const isAgyEnabled = options.isAgyEnabled ?? (() => getSettings().agyEnabled !== false)
  const isCodexEnabled = options.isCodexEnabled ?? (() => getSettings().codexEnabled !== false)
  const bindingStore = options.bindingStore ?? runtime?.bindingStore
  const readMnemon = options.readMnemon ?? readMnemonSnapshot
  const createDriver = options.createDriver ?? ((driverOptions) => new AcpDriver(driverOptions))
  const createCodexDriver = options.createCodexDriver ?? ((driverOptions) => new CodexDriver(driverOptions))

  /**
   * 按会话 ID 维护的活跃外部驱动器（每个会话最多持有一个外部子进程）。
   * @type {Map<string, {backend: 'agy' | 'codex', driver: AcpDriver | CodexDriver, model?: string, cwd: string, busy: boolean, closing?: Promise<void>}>}
   */
  const drivers = new Map()

  /**
   * 记录每个外部会话已注入过的 Mnemon 快照摘要，避免每轮重复注入消耗 token。
   * key 格式：`${dshSessionId}:${backend}:${externalSessionId}`
   * @type {Map<string, string>}
   */
  const injectedMemoryDigests = new Map()

  /**
   * 已挂载路由钩子的 Agent 及其清理函数。
   * @type {Map<string, {agent: object, restore: () => void}>}
   */
  const hookedAgents = new Map()

  /**
   * 获取已知的 AGY 模型 ID 列表（只读内存缓存，不阻塞热路径）。
   *
   * @returns {string[]} 模型 ID 列表
   */
  const knownModelIds = () => (runtime?.cachedModels ?? []).map((item) => item.id)

  /**
   * 获取已知的 Codex 模型 ID 列表（只读内存缓存 + 兜底清单）。
   *
   * @returns {string[]} 模型 ID 列表
   */
  const knownCodexModelIds = () => (runtime?.knownCodexModelIds?.() ?? (runtime?.cachedCodexModels ?? []).map((item) => item.id))

  /**
   * 判定给定模型选择应路由到哪一路：`'agy' | 'codex' | 'native'`。
   *
   * @param {{provider?: string, model?: string} | undefined} selection - 当前模型选择
   * @returns {'agy' | 'codex' | 'native'} 目标后端
   */
  const resolveBackend = (selection) => {
    if (!isEnabled()) return 'native'
    return resolveRouteBackend(selection, {
      knownAgyModels: knownModelIds(),
      knownCodexModels: knownCodexModelIds(),
      agyEnabled: isAgyEnabled(),
      codexEnabled: isCodexEnabled(),
    })
  }

  /**
   * 立即关闭并移除某个会话的外部驱动器，确保无残留子进程占用。
   *
   * @param {string} sessionId - 会话标识
   * @returns {Promise<void>} 完成
   */
  const closeDriver = async (sessionId) => {
    const entry = drivers.get(sessionId)
    if (!entry) return
    drivers.delete(sessionId)
    if (entry.closing) {
      await entry.closing
      return
    }
    entry.closing = Promise.resolve()
      .then(() => entry.driver.close())
      .catch(() => {})
    await entry.closing
  }

  /**
   * 解析某会话的工作目录。
   *
   * @param {object} agent - DSH Agent
   * @returns {string} 绝对路径
   */
  const resolveCwd = (agent) => {
    const fromHeader = agent?.session?.header?.meta?.cwd ?? agent?.session?.header?.cwd
    if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader
    const fromCallback = options.cwdFor?.(agent.id, agent)
    if (typeof fromCallback === 'string' && fromCallback.length > 0) return fromCallback
    return process.cwd()
  }

  /**
   * 清除指定会话在内存中的 Mnemon 注入记录。
   *
   * @param {string} sessionId - DSH 会话 ID
   * @param {'agy' | 'codex'} [backend] - 若指定则仅清除该后端
   */
  const clearInjectedMemoryState = (sessionId, backend) => {
    const prefix = backend ? `${sessionId}:${backend}:` : `${sessionId}:`
    for (const key of [...injectedMemoryDigests.keys()]) {
      if (key.startsWith(prefix)) injectedMemoryDigests.delete(key)
    }
  }

  /**
   * 获取或懒启动某会话的外部驱动器（AGY 或 Codex）；若切换了后端，先关闭旧子进程再启动新子进程。
   *
   * @param {object} agent - DSH Agent
   * @param {'agy' | 'codex'} backend - 目标外部后端
   * @param {string | undefined} modelId - 目标模型 ID
   * @param {object} permissionPolicy - 已映射的权限策略
   * @param {object} settings - 当前生效的运行时开关快照
   * @returns {Promise<{backend: 'agy' | 'codex', driver: AcpDriver | CodexDriver, model?: string, cwd: string, busy: boolean}>} 驱动器条目
   */
  const ensureDriver = async (agent, backend, modelId, permissionPolicy, settings) => {
    const sessionId = agent.id
    const existing = drivers.get(sessionId)
    if (existing && existing.backend === backend && !existing.driver?.client?.closed) {
      if (modelId && existing.model !== modelId) {
        try {
          await existing.driver.setModel(modelId)
          existing.model = modelId
        } catch {
          // 模型切换失败不阻断：保持驱动器当前模型继续执行。
        }
      }
      return existing
    }
    if (existing) {
      await closeDriver(sessionId)
    }

    const cwd = resolveCwd(agent)
    const resumeEnabled = settings.resumeBindings !== false
    const existingBinding = resumeEnabled ? bindingStore?.get?.(sessionId) : undefined
    const autoApprove = runtime.config.autoApprove ?? true

    const driver = backend === 'codex'
      ? createCodexDriver({
          command: runtime.resolvedCodexPath?.() ?? runtime.config.codexPath,
          cwd,
          model: modelId,
          autoApprove,
          resumeThreadId: existingBinding?.codexThreadId,
          ephemeral: !resumeEnabled,
          permissionPolicy,
          ultrafast: Boolean(settings.codexUltrafast),
        })
      : createDriver({
          command: runtime.resolvedAgyPath?.() ?? runtime.config.agyPath,
          cwd,
          model: modelId,
          autoApprove,
          logFile: runtime.config.logFile,
          resumeSessionId: existingBinding?.agySessionId,
          permissionPolicy,
        })

    // EventEmitter 未监听的 error 会抛到宿主，尤其是启动失败或空闲期间断连时。
    driver.on?.('error', (error) => {
      ctx.logger?.warn?.(`dsh-agy-ui ${backend}: ${error.message ?? String(error)}`)
    })
    if (backend === 'codex' && typeof driver.on === 'function') {
      driver.on('rateLimits', (payload) => {
        try {
          options.onCodexRateLimits?.(payload)
        } catch {
          // 额度推送处理异常不影响对话。
        }
      })
    }

    const entry = { backend, driver, model: modelId, cwd, busy: false }
    drivers.set(sessionId, entry)
    try {
      await driver.start()
      if (driver.currentModelId) entry.model = driver.currentModelId
      else if (modelId) entry.model = modelId

      // 启动成功后持久化外部会话 ID（若远端已过期自动重建，会覆盖为新的有效 ID）。
      const externalId = backend === 'codex' ? (driver.threadId ?? driver.sessionId) : driver.sessionId
      if (resumeEnabled && bindingStore && typeof externalId === 'string' && externalId) {
        try {
          bindingStore.set(sessionId, backend === 'codex'
            ? { codexThreadId: externalId, cwd }
            : { agySessionId: externalId, cwd })
        } catch {
          // 绑定持久化失败不阻断对话。
        }
      }
      if (!driver.resumed) {
        clearInjectedMemoryState(sessionId, backend)
      }
      return entry
    } catch (error) {
      drivers.delete(sessionId)
      await driver.close().catch(() => {})
      throw error
    }
  }

  /**
   * 使用外部单循环驱动器（AGY ACP 或 Codex App Server）执行一整个 DSH turn。
   *
   * 严格对齐 `ReactLoopAgent.turn()` 的状态机与 DSH V4 日志契约：
   *   - 读取并推进 `agent.phase`（turn / step / abort）
   *   - 使用原生 `agent.inbox.claim('next-turn', turn)` 认领待办消息
   *   - 新会话首轮写 `user/message` 前先写受保护的 `system/message` 头
   *   - `step` 从 `1` 开始，`turn` 严格连续
   *   - 每次 `tool/call` 前先在 `assistant/message` 中声明匹配的 `tool-call` 块，回合结束前闭合所有未终态工具调用
   *
   * @param {object} agent - 原生 ReactLoopAgent 实例
   * @param {{provider: string, model: string, reasoningEffort?: string}} selection - 本轮命中的模型选择
   * @param {'agy' | 'codex'} backend - 目标外部后端
   * @returns {Promise<boolean>} 是否还有待办输入需要继续下一轮（由 `kick()` 的 while 循环消费）
   */
  const runExternalTurn = async (agent, selection, backend) => {
    const phase = agent.phase
    if (!phase || phase.kind !== 'running') {
      throw new Error(`agent "${agent.id}": ${backend} turn invoked outside running phase`)
    }
    const { signal } = phase.abort
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted'))
    }

    const session = agent.session
    const turn = phase.turn + 1
    try {
      session.append('turn/start', { turn })
    } catch (error) {
      emitAgentError(agent, turn, 0, error)
      throw error
    }
    phase.turn = turn

    let turnEnds = null
    let stepStarted = false
    let driverEntry
    let detachStream

    try {
      signal.throwIfAborted?.()
      const claimed = agent.inbox.claim('next-turn', turn)
      if (!Array.isArray(claimed) || claimed.length === 0) {
        turnEnds = { kind: 'completed' }
        return false
      }

      const settings = getSettings()
      const { text: rawPromptText, images } = await extractUserPayload(claimed, {
        ctx,
        includeImages: settings.imagePassthrough !== false,
        signal,
      })

      const step = 1
      session.append('step/start', { turn, step })
      phase.step = step
      stepStarted = true

      // DSH V4 要求若会话后续切回原生 agent-loop 写入 system/message，则首条 surface 事件必须是 system/message。
      const hasSurfaceHead = Array.isArray(session.log) && session.log.some((ev) => ev?.surfaceOp !== undefined)
      if (!hasSurfaceHead) {
        try {
          session.append('system/message', {
            turn,
            step,
            message: {
              id: randomUUID(),
              role: 'system',
              content: [{
                type: 'text',
                text: backend === 'codex'
                  ? 'ChatGPT Plus (Codex) app-server session'
                  : 'Antigravity (agy) ACP session',
              }],
              source: { kind: 'system-prompt' },
            },
          }, { surfaceOp: 'append' })
        } catch {
          // 若校验格式不匹配则跳过，不阻断主流程。
        }
      }

      for (const message of claimed) {
        session.append('user/message', message, { surfaceOp: 'append' })
      }

      if (rawPromptText.length === 0 && images.length === 0) {
        turnEnds = { kind: 'completed' }
        return false
      }

      const cwd = resolveCwd(agent)
      const autoApprove = runtime.config.autoApprove ?? true
      const dshPermState = readDshPermissionState(agent, ctx)
      const permissionPolicy = backend === 'codex'
        ? mapToCodexPermissionPolicy(dshPermState, {
            followDshPermissions: settings.followDshPermissions !== false,
            autoApprove,
            cwd,
          })
        : mapToAgyPermissionPolicy(dshPermState, {
            followDshPermissions: settings.followDshPermissions !== false,
            autoApprove,
          })

      const targetModel = typeof selection?.model === 'string' && selection.model.length > 0
        ? selection.model
        : (backend === 'agy' ? runtime.activeModel : undefined)

      driverEntry = await ensureDriver(agent, backend, targetModel, permissionPolicy, settings)
      signal.throwIfAborted?.()

      // 若开启「共享 Mnemon 记忆」，仅在外部会话首轮或记忆快照更新时注入精简上下文前缀。
      let promptText = rawPromptText
      const externalId = backend === 'codex'
        ? (driverEntry.driver.threadId ?? driverEntry.driver.sessionId ?? 'default')
        : (driverEntry.driver.sessionId ?? 'default')
      const memKey = `${agent.id}:${backend}:${externalId}`
      let pendingMemoryDigest
      if (settings.shareMnemonMemory !== false) {
        try {
          const snapshot = await readMnemon({
            ctx,
            sessionId: agent.id,
            workspaceId: cwd,
            signal,
          })
          if (snapshot?.contextText && injectedMemoryDigests.get(memKey) !== snapshot.digest) {
            promptText = promptText
              ? `${snapshot.contextText}\n\n${promptText}`
              : snapshot.contextText
            pendingMemoryDigest = snapshot.digest
          }
        } catch {
          // Mnemon 只读获取失败不阻断对话。
        }
      }

      // 无图片时保持纯文本零额外开销；有图片时按各自协议构造多模态载荷。
      const sendPayload = images.length > 0
        ? (backend === 'codex'
            ? buildCodexTurnInput(promptText, images)
            : buildAgyPromptBlocks(promptText, images))
        : promptText

      driverEntry.busy = true
      const streamBridge = bindTurnStream(agent, driverEntry.driver, {
        turn,
        step,
        selection,
        defaultProvider: backend,
      })
      detachStream = streamBridge.detach

      try {
        await driverEntry.driver.send(sendPayload, signal, {
          permissionPolicy,
          ultrafast: Boolean(settings.codexUltrafast),
        })
        if (pendingMemoryDigest) {
          injectedMemoryDigests.set(memKey, pendingMemoryDigest)
        }
        streamBridge.finalize()
        turnEnds = { kind: 'completed' }
      } catch (error) {
        streamBridge.abort()
        // 若驱动器子进程已异常退出，清理坏实例以便下轮重建。
        if (driverEntry.driver?.client?.closed) {
          void closeDriver(agent.id)
        }
        throw error
      }
    } catch (error) {
      const cancelCause = readCancelCause(signal)
      turnEnds = cancelCause === undefined
        ? {
            kind: 'error',
            error: {
              message: error instanceof Error ? error.message : String(error),
              code: 'UNKNOWN',
            },
          }
        : {
            kind: 'aborted',
            reason: cancelCause,
          }

      if (!stepStarted) {
        try {
          agent.inbox.returnClaims?.()
        } catch {
          // 忽略无法退回的 claim。
        }
      }

      if (cancelCause === undefined) {
        emitAgentError(agent, turn, phase.step ?? 0, error)
      }
      throw error
    } finally {
      if (driverEntry) driverEntry.busy = false
      detachStream?.()
      if (stepStarted) {
        try {
          session.append('step/end', { turn, step: phase.step || 1 })
        } catch {
          // 会话已分离时忽略。
        }
      }
      try {
        session.append('turn/end', { turn, reason: turnEnds ?? { kind: 'completed' } })
      } catch {
        // 会话已分离时忽略。
      }
      try {
        options.onTurnEnd?.(backend)
      } catch {
        // 额度刷新异常不得影响会话主流程。
      }
    }

    if (!agent.inbox.hasPending) return false
    phase.abort = new AbortController()
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  /**
   * 给单个原生 `ReactLoopAgent` 实例挂载模型感知三路路由钩子。
   *
   * @param {object} agent - DSH Agent 实例
   */
  const attachAgent = (agent) => {
    if (!agent || typeof agent.id !== 'string') return
    if (hookedAgents.has(agent.id)) return
    if (typeof agent.turn !== 'function') return

    const originalTurn = agent.turn
    const routedTurn = async function routedTurnWrapper(...args) {
      const selection = agent.model?.current?.()
      const backend = resolveBackend(selection)
      if (backend === 'native') {
        // 当前为原生模型（DeepSeek / MiniMax 等）：确保无残留外部子进程，直接透传原生 agent-loop。
        if (drivers.has(agent.id)) {
          await closeDriver(agent.id)
        }
        return originalTurn.apply(this, args)
      }
      return runExternalTurn(this, selection, backend)
    }

    agent.turn = routedTurn

    // 监听本会话的 `model/selection` 事件：三路切换时立刻关闭旧的外部子进程，保证零残留。
    let disposeSelectionListener
    if (agent.ctx && typeof agent.ctx.on === 'function') {
      disposeSelectionListener = agent.ctx.on('session/event', (subject, event) => {
        if (subject !== agent.session) return
        if (event?.type !== 'model/selection') return
        const nextSelection = event.data
        const nextBackend = resolveBackend(nextSelection)
        const entry = drivers.get(agent.id)
        if (nextBackend === 'native') {
          if (entry) void closeDriver(agent.id)
          return
        }
        if (entry && entry.backend !== nextBackend) {
          // 从 agy 切到 codex 或从 codex 切到 agy：立即销毁旧驱动子进程。
          void closeDriver(agent.id)
          return
        }
        const nextModel = typeof nextSelection?.model === 'string' ? nextSelection.model : undefined
        if (entry && !entry.busy && nextModel && entry.model !== nextModel) {
          entry.model = nextModel
          void entry.driver.setModel(nextModel).catch(() => {})
        }
      })
    }

    const restore = () => {
      if (agent.turn === routedTurn) {
        agent.turn = originalTurn
      }
      disposeSelectionListener?.()
      hookedAgents.delete(agent.id)
    }

    hookedAgents.set(agent.id, { agent, restore })
  }

  // 1. 补挂当前已经存活的 Agent。
  for (const existingAgent of ctx.agents?.list?.() ?? []) {
    attachAgent(existingAgent)
  }

  // 2. 监听后续新建或恢复的 Agent。
  const disposeCreated = ctx.on?.('agent/created', ({ agent }) => {
    attachAgent(agent)
  })
  const disposeDisposed = ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id
    if (!id) return
    hookedAgents.get(id)?.restore()
    void closeDriver(id)
  })

  return {
    /**
     * 当前活跃的外部驱动器数量（AGY + Codex 合计）。
     *
     * @returns {number} 数量
     */
    activeDriverCount() {
      return drivers.size
    },
    /**
     * 返回活跃外部子进程的细分计数（AGY / Codex / 合计）。
     *
     * @returns {{total: number, agy: number, codex: number}} 计数明细
     */
    activeDriverBreakdown() {
      let agy = 0
      let codex = 0
      for (const entry of drivers.values()) {
        if (entry.backend === 'codex') codex += 1
        else agy += 1
      }
      return { total: agy + codex, agy, codex }
    },
    /**
     * 立即释放当前所有活跃的外部驱动子进程（用于总开关关闭或强制重置）。
     *
     * @returns {Promise<number>} 释放的子进程数
     */
    async closeAllDrivers() {
      const ids = [...drivers.keys()]
      await Promise.allSettled(ids.map((id) => closeDriver(id)))
      return ids.length
    },
    /**
     * 立即释放指定后端（`'agy'` 或 `'codex'`）的所有活跃外部子进程。
     *
     * @param {'agy' | 'codex'} backend - 目标后端
     * @returns {Promise<number>} 释放的子进程数
     */
    async closeDriversByBackend(backend) {
      const ids = []
      for (const [id, entry] of drivers.entries()) {
        if (entry.backend === backend) ids.push(id)
      }
      await Promise.allSettled(ids.map((id) => closeDriver(id)))
      return ids.length
    },
    /**
     * 重置指定会话的外部绑定：关闭对应外部驱动器、删除持久化绑定并重置 Mnemon 首轮注入状态。
     *
     * @param {string} sessionId - DSH 会话 ID
     * @returns {Promise<{sessionId: string, hadBinding: boolean, closedDriver: boolean}>} 重置结果
     */
    async resetSessionBinding(sessionId) {
      const cleanId = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (!cleanId) {
        return { sessionId: '', hadBinding: false, closedDriver: false }
      }
      const closedDriver = drivers.has(cleanId)
      if (closedDriver) {
        await closeDriver(cleanId)
      }
      const hadBinding = Boolean(bindingStore?.delete?.(cleanId))
      clearInjectedMemoryState(cleanId)
      return { sessionId: cleanId, hadBinding, closedDriver }
    },
    /**
     * 检查指定会话是否持有活跃的外部驱动器。
     *
     * @param {string} sessionId - 会话标识
     * @returns {boolean} 是否存在
     */
    hasDriver(sessionId) {
      return drivers.has(sessionId)
    },
    /**
     * 返回指定会话当前持有的外部驱动器后端类型。
     *
     * @param {string} sessionId - 会话标识
     * @returns {'agy' | 'codex' | undefined} 后端类型
     */
    getDriverBackend(sessionId) {
      return drivers.get(sessionId)?.backend
    },
    /**
     * 返回任一活跃的 Codex 驱动器实例（供额度查询直接复用，避免额外拉起进程）。
     *
     * @returns {CodexDriver | undefined} 活跃的 CodexDriver
     */
    getActiveCodexDriver() {
      for (const entry of drivers.values()) {
        if (entry.backend === 'codex' && entry.driver && !entry.driver.client?.closed) {
          return entry.driver
        }
      }
      return undefined
    },
    /**
     * 卸载路由层：恢复所有原生 `agent.turn` 并关闭全部外部子进程。
     *
     * @returns {Promise<void>} 完成
     */
    async dispose() {
      disposeCreated?.()
      disposeDisposed?.()
      for (const { restore } of [...hookedAgents.values()]) {
        restore()
      }
      hookedAgents.clear()
      injectedMemoryDigests.clear()
      const ids = [...drivers.keys()]
      await Promise.allSettled(ids.map((id) => closeDriver(id)))
    },
  }
}

/**
 * 把单轮 AGY ACP 的流式更新（正文、思考轨迹、工具调用卡片）映射到 DSH Session 事件与实时流式帧。
 *
 * 严格遵循 DSH `AssistantStreamAccumulator` 块索引规范：
 *   - 同一段思考或正文共享固定的 `blockIndex`，`frameIndex` 单调递增；
 *   - 收到 `tool_call` 时先落盘之前的思考/正文块，再登记 `assistant/message (tool-call)` + `tool/call`；
 *   - 收到终态 `tool_call_update` 时落盘 `tool/result`；
 *   - 工具执行完后若 AGY 继续输出新的思考/正文，自动开启新的流式 attempt 呈现。
 *
 * @param {object} agent - DSH ReactLoopAgent
 * @param {AcpDriver} driver - ACP 驱动器
 * @param {{turn: number, step: number, selection: {provider?: string, model?: string}}} meta - 回合元数据
 * @returns {{finalize: () => void, abort: () => void, detach: () => void}} 控制器
 */
function bindTurnStream(agent, driver, meta) {
  const { session } = agent
  const { turn, step, selection, defaultProvider = 'agy' } = meta
  const provider = selection?.provider || defaultProvider
  const model = selection?.model || defaultProvider

  /** @type {Map<string, {name: string, args: string}>} */
  const openTools = new Map()
  /** @type {Map<string, string>} 原始外部 toolCallId → 跨模型安全短 ID（≤36 字符，兼容 MiniMax/OpenAI/Anthropic/DeepSeek） */
  const safeCallIds = new Map()
  const normalizeCallId = (rawId) => {
    const key = String(rawId)
    const cached = safeCallIds.get(key)
    if (cached) return cached
    const normalized = /^[a-zA-Z0-9_-]{1,36}$/.test(key)
      ? key
      : `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`
    safeCallIds.set(key, normalized)
    return normalized
  }
  let latestUsage

  // 当前正在累积的文本/思考流状态（遇到 tool_call 或回合结束时落盘并重置）。
  let reasoningText = ''
  let messageText = ''
  /** @type {string[]} 本轮已落盘的助手正文片段，回合结束时用于提取交付文件卡片。 */
  const emittedAssistantTexts = []
  let accumulator = new CompactStreamAccumulator()
  let started = false
  let attemptId = ''
  let frameIndex = 0
  let nextBlockIndex = 0
  let reasoningBlockIndex
  let textBlockIndex

  const nextRevision = () => {
    if (typeof agent.assistantStreamRevision === 'number') {
      agent.assistantStreamRevision += 1
      return agent.assistantStreamRevision
    }
    return Date.now()
  }

  const nextAttemptId = () => {
    if (typeof agent.assistantAttemptCounter === 'number') {
      agent.assistantAttemptCounter += 1
      return `${session.id}:${agent.assistantAttemptCounter}`
    }
    return `agy-${randomUUID()}`
  }

  const emitFrame = (frame) => {
    try {
      if (typeof agent.dispatch?.emit === 'function') {
        agent.dispatch.emit('agent/assistant-stream', { frame })
      } else {
        agent.ctx?.dispatch?.('agent/assistant-stream', { agent, frame })
      }
    } catch {
      // 实时帧发送失败不影响持久化路径。
    }
  }

  const resetStreamBuffer = () => {
    reasoningText = ''
    messageText = ''
    accumulator = new CompactStreamAccumulator()
    started = false
    attemptId = ''
    frameIndex = 0
    nextBlockIndex = 0
    reasoningBlockIndex = undefined
    textBlockIndex = undefined
  }

  const pushDelta = (kind, text) => {
    if (!text) return
    if (!started) {
      started = true
      attemptId = nextAttemptId()
      emitFrame({
        type: 'start',
        attemptId,
        revision: nextRevision(),
        turn,
        step,
      })
    }
    let blockIndex
    if (kind === 'reasoning-delta') {
      if (reasoningBlockIndex === undefined) reasoningBlockIndex = nextBlockIndex++
      blockIndex = reasoningBlockIndex
      reasoningText += text
    } else {
      if (textBlockIndex === undefined) textBlockIndex = nextBlockIndex++
      blockIndex = textBlockIndex
      messageText += text
    }

    const time = Date.now()
    const chunk = { type: kind, index: blockIndex, text }
    try {
      accumulator.push({ time, chunk })
    } catch {
      // 累积器异常时仍保留实时帧。
    }
    emitFrame({
      type: 'chunk',
      attemptId,
      revision: nextRevision(),
      index: frameIndex++,
      time,
      chunk,
    })
  }

  const flushBufferedAssistant = (options = {}) => {
    const hasContent = reasoningText.length > 0 || messageText.length > 0
    if (!hasContent && !started) return

    if (!hasContent) {
      emitFrame({
        type: 'end',
        attemptId,
        revision: nextRevision(),
        index: frameIndex,
        outcome: { kind: 'abandoned' },
      })
      resetStreamBuffer()
      return
    }

    const content = []
    if (reasoningText.length > 0) content.push({ type: 'reasoning', text: reasoningText })
    if (messageText.length > 0) {
      content.push({ type: 'text', text: messageText })
      emittedAssistantTexts.push(messageText)
    }
    const stream = [...accumulator.snapshot()]
    const usage = options.includeUsage ? mapUsage(latestUsage) : undefined

    let committedSeq
    try {
      const event = session.append('assistant/message', {
        turn,
        step,
        message: buildAssistantMessage(content, provider, model),
        ...(options.interrupted ? { interrupted: true } : {}),
        ...(usage ? { usage } : {}),
        stream,
      }, { surfaceOp: 'append' })
      committedSeq = event?.seq
    } catch {
      // 会话已分离时放弃。
    }

    if (started) {
      emitFrame({
        type: 'end',
        attemptId,
        revision: nextRevision(),
        index: frameIndex,
        outcome: committedSeq !== undefined
          ? { kind: 'committed', eventType: 'assistant/message', seq: committedSeq }
          : { kind: 'abandoned' },
      })
    }
    resetStreamBuffer()
  }

  const closeOpenTools = (isError) => {
    for (const callId of [...openTools.keys()]) {
      openTools.delete(callId)
      try {
        session.append('tool/result', {
          turn,
          step,
          message: buildToolResultMessage(callId, '', isError),
        }, { surfaceOp: 'append' })
      } catch {
        // 忽略。
      }
    }
  }

  const onMessage = (payload) => {
    if (payload?.role === 'user') return
    const text = typeof payload?.content === 'string' ? payload.content : payload?.content?.text
    if (typeof text === 'string' && text.length > 0) {
      pushDelta('text-delta', text)
    }
  }

  const onThought = (payload) => {
    const text = payload?.content?.text ?? payload?.text
    if (typeof text === 'string' && text.length > 0) {
      pushDelta('reasoning-delta', text)
    }
  }

  const onUsage = (payload) => {
    if (payload?.usage) latestUsage = payload.usage
  }

  const onTool = (payload) => {
    const rawCallId = payload?.toolCallId
    if (!rawCallId) return
    const callId = normalizeCallId(rawCallId)
    const status = payload.status ?? 'pending'
    const terminal = status === 'completed' || status === 'failed'
      || status === 'cancelled' || status === 'rejected'

    if (!terminal) {
      if (openTools.has(callId)) return
      // 先把工具调用之前已输出的正文/思考落盘，保证时间线顺序清晰。
      flushBufferedAssistant({ includeUsage: false })

      const name = payload.name ?? payload.title ?? callId
      const args = rawArgsOf(payload)
      openTools.set(callId, { name, args })
      try {
        session.append('assistant/message', {
          turn,
          step,
          message: buildAssistantMessage([{
            type: 'tool-call',
            id: callId,
            name,
            arguments: args,
          }], provider, model),
          stream: [],
        }, { surfaceOp: 'append' })
        session.append('tool/call', {
          turn,
          step,
          callId,
          name,
          arguments: args,
        })
      } catch {
        openTools.delete(callId)
      }
      return
    }

    if (!openTools.has(callId)) {
      // 某些工具调用可能仅发出终态事件：补写匹配的 assistant/message (tool-call) 与 tool/call，确保 V4 日志完整闭合。
      flushBufferedAssistant({ includeUsage: false })
      const name = payload.name ?? payload.title ?? callId
      const args = rawArgsOf(payload)
      try {
        session.append('assistant/message', {
          turn,
          step,
          message: buildAssistantMessage([{
            type: 'tool-call',
            id: callId,
            name,
            arguments: args,
          }], provider, model),
          stream: [],
        }, { surfaceOp: 'append' })
        session.append('tool/call', {
          turn,
          step,
          callId,
          name,
          arguments: args,
        })
      } catch {
        return
      }
    } else {
      openTools.delete(callId)
    }
    try {
      session.append('tool/result', {
        turn,
        step,
        message: buildToolResultMessage(
          callId,
          toolResultText(payload),
          status === 'failed' || status === 'rejected',
        ),
      }, { surfaceOp: 'append' })
    } catch {
      // 忽略无法落盘的工具结果。
    }
  }

  const onDone = (payload) => {
    if (payload?.usage) latestUsage = payload.usage
  }

  driver.on('message', onMessage)
  driver.on('thought', onThought)
  driver.on('usage', onUsage)
  driver.on('tool', onTool)
  driver.on('done', onDone)

  let detached = false
  const detach = () => {
    if (detached) return
    detached = true
    driver.off('message', onMessage)
    driver.off('thought', onThought)
    driver.off('usage', onUsage)
    driver.off('tool', onTool)
    driver.off('done', onDone)
  }

  const emitDeliverables = () => {
    if (emittedAssistantTexts.length === 0) return
    const files = extractPresentedFiles(emittedAssistantTexts.join('\n'))
    if (files.length === 0) return
    try {
      session.append('deliverables/presented', {
        turn,
        callId: `dsh-agy-present-${randomUUID()}`,
        files,
      })
    } catch {
      // 会话已分离或宿主不支持时静默忽略。
    }
  }

  return {
    finalize() {
      closeOpenTools(false)
      flushBufferedAssistant({ includeUsage: true })
      emitDeliverables()
    },
    abort() {
      closeOpenTools(true)
      flushBufferedAssistant({ includeUsage: false, interrupted: true })
    },
    detach,
  }
}

/**
 * 构造符合 DSH 规范的 AssistantMessage。
 *
 * @param {Array<object>} content - 内容块
 * @param {string} provider - 提供商
 * @param {string} model - 模型 ID
 * @returns {object} AssistantMessage
 */
function buildAssistantMessage(content, provider, model) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content,
    source: { kind: 'model', provider, model },
  }
}

/**
 * 构造符合 DSH 原生 `tool/result` 持久化规范的 ToolResultMessage。
 * 必须使用 `role: 'tool'` + 顶层 `toolCallId` + `content: [{ type: 'text', text }]`，
 * 否则会触发 DSH v4 会话日志校验失败并中断后续落盘（导致重启后丢失聊天记录）。
 *
 * @param {string} callId - 规范化后的工具调用 ID
 * @param {string} text - 工具返回文本
 * @param {boolean} isError - 是否失败
 * @returns {object} ToolResultMessage
 */
function buildToolResultMessage(callId, text, isError) {
  return {
    id: randomUUID(),
    role: 'tool',
    content: [{ type: 'text', text: typeof text === 'string' ? text : '' }],
    source: { kind: 'tool', callId },
    toolCallId: callId,
    isError: Boolean(isError),
  }
}

/**
 * 读取取消原因，兼容 DSH 的 AgentCancelCause 结构。
 *
 * @param {AbortSignal} signal - 中止信号
 * @returns {object | undefined} 取消原因
 */
function readCancelCause(signal) {
  if (!signal?.aborted) return undefined
  const cause = signal.reason
  if (cause && typeof cause === 'object' && typeof cause.kind === 'string') {
    if (cause.kind === 'hook') return { kind: 'hook', reason: cause.reason }
    if (cause.kind === 'user' || cause.kind === 'parent' || cause.kind === 'disposed') {
      return { kind: cause.kind }
    }
  }
  return { kind: 'user' }
}

/**
 * 广播 Agent 级错误事件。
 *
 * @param {object} agent - Agent 实例
 * @param {number} turn - 回合号
 * @param {number} step - 步骤号
 * @param {unknown} error - 错误对象
 */
function emitAgentError(agent, turn, step, error) {
  try {
    if (typeof agent.dispatch?.emit === 'function') {
      agent.dispatch.emit('agent/error', { turn, step, error })
    } else {
      agent.ctx?.dispatch?.('agent/error', { agent, turn, step, error })
    }
  } catch {
    // 忽略错误广播异常。
  }
}

/**
 * 从 ACP 工具更新中提取参数并统一序列化为 JSON 字符串。
 *
 * @param {object} payload - 工具更新载荷
 * @returns {string} JSON 字符串
 */
function rawArgsOf(payload) {
  const raw = payload?.args ?? payload?.rawInput ?? payload?.raw?.rawInput ?? payload?.raw?.args
  if (typeof raw === 'string') return raw
  if (raw === undefined || raw === null) return '{}'
  try {
    return JSON.stringify(raw)
  } catch {
    return '{}'
  }
}

/**
 * 把 ACP 的用量统计映射成 DSH 的 TokenUsage。
 *
 * @param {object} usage - ACP 用量统计
 * @returns {object | undefined} DSH TokenUsage
 */
function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  const inputTokens = num(usage.inputTokens)
  const outputTokens = num(usage.outputTokens)
  const cacheReadTokens = num(usage.cachedReadTokens)
  const cacheWriteTokens = num(usage.cachedWriteTokens)
  const reasoningTokens = num(usage.thoughtTokens)
  const totalTokens = num(usage.totalTokens)
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  }
}

/**
 * 从 ACP 工具更新中提取可展示的结果文本。
 *
 * @param {object} payload - 工具更新载荷
 * @returns {string} 结果文本
 */
function toolResultText(payload) {
  const content = payload?.content
  const rawContent = payload?.raw?.content
  if (Array.isArray(content)) {
    const joined = joinContent(content)
    if (joined) return joined
  }
  if (Array.isArray(rawContent)) {
    const joined = joinContent(rawContent)
    if (joined) return joined
  }
  const output = payload?.output ?? payload?.rawOutput ?? payload?.raw?.rawOutput
  const candidates = [output?.output, output?.stderr, payload?.raw?.output]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return payload?.status ?? ''
}

/**
 * 把 ACP 的内容块数组拼接为纯文本。
 *
 * @param {unknown[]} blocks - 内容块数组
 * @returns {string} 拼接后的文本
 */
function joinContent(blocks) {
  return blocks
    .map((block) => {
      if (typeof block?.text === 'string') return block.text
      if (typeof block?.content?.text === 'string') return block.content.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}
