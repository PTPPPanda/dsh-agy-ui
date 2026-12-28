/**
 * ACP Agent 工厂：接管 DSH 的 Agent Runtime。
 *
 * 本工厂替代内置 `@deepseek-ai/dsh-agent-loop` 的工厂位置：
 *   - `createAgent`：新建持久化会话 + ACP 驱动器，发布 Agent。
 *   - `resume`：打开持久化会话 + ACP 驱动器，发布 Agent。
 *   - `createFromData`：接管调用方交来的可写会话数据。
 *
 * 生命周期与 agent-loop 保持一致：进入注册表 → 广播 `agent/created` →
 * 持有可释放的句柄；释放时先停驱动器，再退出注册表。
 *
 * 凭证边界：所有鉴权与工具执行都发生在 agy 进程内，本模块不接触任何凭证文件。
 */

import { randomUUID } from 'node:crypto'
import { AssistantStreamAccumulator } from '@deepseek-ai/dsh-llm/assistant-stream'
import { createScope } from '@deepseek-ai/dsh-scope'
import { AcpDriver } from './driver.mjs'
import { AgyAgent } from './agent.mjs'

/**
 * 创建一个由 agy ACP 驱动的 AgentFactory。
 *
 * @param {object} options - 工厂选项
 * @param {object} options.ctx - 插件运行时上下文（提供 sessionData / sessions / agents 服务）
 * @param {string} options.command - `agy` 可执行文件的绝对路径
 * @param {string | (() => string | undefined)} [options.model] - 默认模型 ID，或返回它的函数
 * @param {boolean} [options.autoApprove] - 是否自动批准 agy 的权限请求
 * @param {string} [options.logFile] - agy ACP 日志文件路径
 * @param {(sessionId: string) => string} [options.cwdFor] - 按会话标识解析工作目录
 * @param {() => void} [options.onTurnEnd] - 每轮对话结束后的回调（如刷新实时额度）
 * @returns {object} DSH AgentFactory
 */
export function createAgyFactory(options) {
  const { ctx } = options

  /**
   * 启动一个 ACP 驱动器并建立会话。
   *
   * @param {string} sessionId - 会话标识
   * @param {string} cwd - 工作目录
   * @returns {Promise<AcpDriver>} 已建立的驱动器
   */
  const startDriver = async (sessionId, cwd) => {
    const model = typeof options.model === 'function' ? options.model() : options.model
    const driver = new AcpDriver({
      command: options.command,
      cwd,
      model,
      autoApprove: options.autoApprove ?? true,
      logFile: options.logFile,
    })
    await driver.start()
    return driver
  }

  /**
   * 构造并发布一个 Agent。
   *
   * @param {object} ownerCtx - 调用方上下文（拥有事务与句柄）
   * @param {object} init - 初始化参数
   * @param {object} init.session - 已准备好的 Session
   * @param {object} init.data - 会话数据（释放时关闭）
   * @param {object} init.agentOptions - 路由与输出控制
   * @param {object} [init.setup] - 创建期组装回调
   * @param {AbortSignal} [init.signal] - 创建取消信号
   * @param {string} init.source - 会话启动来源
   * @returns {Promise<{agent: AgyAgent, dispose: () => Promise<void>}>} Agent 句柄
   */
  const initializeAgent = async (ownerCtx, init) => {
    const { session, data, agentOptions, setup, signal, source } = init
    const id = session.id
    const cwd = session?.header?.meta?.cwd ?? session?.header?.cwd ?? options.cwdFor?.(id) ?? process.cwd()

    const driver = await startDriver(id, cwd)
    const agent = new AgyAgent({
      id,
      driver,
      session,
      ctx,
      agentOptions,
    })
    const scope = createScope(ctx, agent)
    agent.scope = scope
    agent.ctx = scope.ctx

    // 把 ACP 的流式更新接到 DSH 的 Session 事件流上。
    const detachStream = attachSessionStream(agent, driver, { onTurnEnd: options.onTurnEnd })
    let detachSession
    let detachAgent
    let announced = false

    try {
      detachSession = agent.ctx.sessions.enter(session)
      agent.ctx.sessions.announce(session)
      if (setup) {
        const commit = await setup(agent.ctx, agent)
        commit?.commit?.()
      }
      detachAgent = ctx.agents.enter(agent)
      await ctx.agents.announce(agent, source, signal)
      announced = true
    } catch (error) {
      detachStream()
      detachAgent?.()
      detachSession?.()
      scope.dispose?.()
      await driver.close()
      await data?.close?.().catch(() => {})
      throw error
    }

    return {
      agent,
      async dispose() {
        try {
          agent.cancel(new Error(`agent "${id}" disposed`), { keepInbox: true })
          await driver.close()
          detachStream()
          detachAgent?.()
          detachSession?.()
          scope.dispose?.()
          if (announced) {
            await ctx.agents.announce?.(agent, 'clear').catch(() => {})
          }
          await data?.close?.().catch(() => {})
        } catch {
          // 释放失败不得阻止其余清理步骤。
        }
      },
    }
  }

  return {
    /**
     * 在调用方给定的会话标识上新建一个 Agent。
     *
     * @param {object} ownerCtx - 调用方上下文
     * @param {object} createOptions - 创建选项
     * @returns {Promise<{agent: AgyAgent, dispose: () => Promise<void>}>} Agent 句柄
     */
    async createAgent(ownerCtx, createOptions) {
      const sessionId = createOptions.sessionId
      const meta = createOptions.meta === undefined ? undefined : { ...createOptions.meta }
      const data = await ctx.sessionData.create(sessionId, meta, createOptions)
      let session
      try {
        session = ctx.sessions.prepare(data, { mode: 'create' })
      } catch (error) {
        await data.close().catch(() => {})
        throw error
      }
      return initializeAgent(ownerCtx, {
        session,
        data,
        agentOptions: createOptions.agentOptions ?? {},
        setup: createOptions.setup,
        signal: createOptions.signal,
        source: 'startup',
      })
    },

    /**
     * 打开持久化会话并在其上恢复一个 Agent。
     *
     * @param {object} ownerCtx - 调用方上下文
     * @param {object} resumeOptions - 恢复选项
     * @returns {Promise<{agent: AgyAgent, dispose: () => Promise<void>}>} Agent 句柄
     */
    async resume(ownerCtx, resumeOptions) {
      const persistence = ctx.get?.('sessionPersistence')
      if (persistence === undefined) {
        throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)')
      }
      const id = resumeOptions.resumeSessionId
      const data = await ctx.sessionData.open(id, { mode: 'write', signal: resumeOptions.signal })
      let session
      try {
        session = ctx.sessions.prepare(data, { mode: 'restore' })
        await data.flush()
      } catch (error) {
        await data.close().catch(() => {})
        throw error
      }
      return initializeAgent(ownerCtx, {
        session,
        data,
        agentOptions: resumeOptions.agentOptions ?? {},
        setup: resumeOptions.setup,
        signal: resumeOptions.signal,
        source: 'resume',
      })
    },

    /**
     * 接管调用方交来的可写会话数据并在其上建立一个 Agent。
     *
     * @param {object} ownerCtx - 调用方上下文
     * @param {object} data - 可写会话数据
     * @param {object} dataOptions - 创建选项
     * @returns {Promise<{agent: AgyAgent, dispose: () => Promise<void>}>} Agent 句柄
     */
    async createFromData(ownerCtx, data, dataOptions) {
      let session
      try {
        session = ctx.sessions.prepare(data, { mode: dataOptions.mode })
        if (dataOptions.mode === 'restore' && dataOptions.signal?.aborted !== true) {
          await data.flush()
        }
      } catch (error) {
        await data.close().catch(() => {})
        throw error
      }
      return initializeAgent(ownerCtx, {
        session,
        data,
        agentOptions: dataOptions.agentOptions ?? {},
        setup: dataOptions.setup,
        signal: dataOptions.signal,
        source: dataOptions.mode === 'create' ? 'startup' : 'resume',
      })
    },
  }
}

/**
 * 把 ACP 驱动器的流式更新接到 DSH 的 Session 事件流。
 *
 * 事件映射（本机 agy acp v1.6.4 实测）：
 *   - `agent_message_chunk` → 实时 `agent/assistant-stream` 帧 + `assistant/message` 的 text 块
 *   - `agent_thought_chunk` → 实时 `agent/assistant-stream` 帧 + `assistant/message` 的 reasoning 块
 *   - `tool_call`（status=in_progress）→ `tool/call`
 *   - `tool_call_update`（status=completed/failed/…）→ `tool/result`
 *   - `session_info_update` → 会话标题
 *
 * @param {AgyAgent} agent - 目标 Agent
 * @param {AcpDriver} driver - ACP 驱动器
 * @param {{onTurnEnd?: () => void}} [hooks] - 生命周期回调
 * @returns {() => void} 解除监听
 */
function attachSessionStream(agent, driver, hooks = {}) {
  const session = agent.session
  /** @type {{text: string, reasoning: string, toolCalls: Map<string, object>}} */
  const state = { text: '', reasoning: '', toolCalls: new Map() }
  /** 官方流式累积器：把分片打包成可持久化的 stream 记录。 */
  const accumulator = new AssistantStreamAccumulator()
  /** 本次尝试的稳定标识。 */
  const attemptId = `agy-${randomUUID()}`
  /** 实时帧修订号。 */
  let revision = 0
  /** 本次尝试已发出的分片数。 */
  let chunkIndex = 0
  /** 本次尝试是否已经开始（用于发 start 帧）。 */
  let started = false

  /**
   * 广播一个实时流式帧。
   *
   * @param {object} frame - 帧载荷
   */
  const publish = (frame) => {
    try {
      agent.ctx.dispatch?.('agent/assistant-stream', { agent, frame })
    } catch {
      // 实时帧广播失败不影响持久化路径。
    }
  }

  /**
   * 记录一个分片：写累积器并发实时帧。
   *
   * @param {'text-delta' | 'reasoning-delta'} type - 分片类型
   * @param {string} text - 分片文本
   */
  const pushChunk = (type, text) => {
    if (text.length === 0) return
    if (!started) {
      started = true
      publish({ type: 'start', attemptId, revision, turn: agent.turn, step: agent.step })
    }
    const index = chunkIndex++
    const time = Date.now()
    const chunk = { type, index, text }
    try {
      accumulator.push({ time, chunk })
    } catch {
      // 累积失败时退化为不记录 stream，但仍发实时帧。
    }
    publish({ type: 'chunk', attemptId, revision, index, time, chunk })
  }

  /**
   * 落盘一条助手消息。
   *
   * @param {object} [usage] - 本次尝试的用量统计
   */
  const flushAssistant = (usage) => {
    if (state.text.length === 0 && state.reasoning.length === 0) return
    const content = []
    if (state.reasoning.length > 0) content.push({ type: 'reasoning', text: state.reasoning })
    if (state.text.length > 0) content.push({ type: 'text', text: state.text })
    const stream = accumulator.snapshot()
    state.text = ''
    state.reasoning = ''
    try {
      session.append('assistant/message', {
        turn: agent.turn,
        step: agent.step,
        message: {
          id: randomUUID(),
          role: 'assistant',
          content,
          source: { kind: 'model', provider: agent.options.provider ?? 'agy', model: agent.options.model ?? 'agy' },
        },
        stream: [...stream],
        ...(usage ? { usage: mapUsage(usage) } : {}),
      }, { surfaceOp: 'append' })
    } catch {
      // 会话已分离或事件校验失败时放弃这一段增量。
    }
    if (started) {
      publish({
        type: 'end',
        attemptId,
        revision,
        index: chunkIndex,
        outcome: { kind: 'committed', eventType: 'assistant/message' },
      })
      started = false
      revision += 1
      chunkIndex = 0
    }
  }

  const onMessage = (payload) => {
    if (payload?.role === 'user') return
    const text = typeof payload?.content === 'string'
      ? payload.content
      : payload?.content?.text
    if (typeof text !== 'string') return
    state.text += text
    pushChunk('text-delta', text)
  }
  const onThought = (payload) => {
    const text = payload?.content?.text ?? payload?.text
    if (typeof text !== 'string') return
    state.reasoning += text
    pushChunk('reasoning-delta', text)
  }
  const onTool = (payload) => {
    const callId = payload?.toolCallId
    if (!callId) return
    const previous = state.toolCalls.get(callId)
    const status = payload.status ?? 'pending'
    const terminal = status === 'completed' || status === 'failed'
      || status === 'cancelled' || status === 'rejected'

    if (!terminal) {
      // 进行中：只在第一次看到时先在 assistant/message 中声明 tool-call，再登记 tool/call。
      if (!previous) {
        const name = payload.name ?? payload.title ?? callId
        const args = rawArgsOf(payload)
        state.toolCalls.set(callId, { payload, name, args })
        try {
          session.append('assistant/message', {
            turn: agent.turn,
            step: agent.step,
            message: {
              id: randomUUID(),
              role: 'assistant',
              content: [{
                type: 'tool-call',
                id: callId,
                name,
                arguments: args,
              }],
              source: { kind: 'model', provider: agent.options.provider ?? 'agy', model: agent.options.model ?? 'agy' },
            },
            stream: [],
          }, { surfaceOp: 'append' })
          session.append('tool/call', {
            turn: agent.turn,
            step: agent.step,
            callId,
            name,
            arguments: args,
          })
        } catch {
          state.toolCalls.delete(callId)
        }
      }
      return
    }
    if (!previous) return
    state.toolCalls.delete(callId)
    try {
      session.append('tool/result', {
        turn: agent.turn,
        step: agent.step,
        message: {
          id: randomUUID(),
          role: 'user',
          content: [{
            type: 'tool-result',
            toolCallId: callId,
            content: [{ type: 'text', text: toolResultText(payload) }],
            isError: status === 'failed' || status === 'rejected',
          }],
          source: { kind: 'tool', callId },
        },
      }, { surfaceOp: 'append' })
    } catch {
      // 忽略无法记录的工具结果。
    }
  }
  const onDone = (payload) => {
    // 若有未收到终态更新的 tool/call，在 step/end 前补发空 tool/result 闭合生命周期。
    for (const callId of [...state.toolCalls.keys()]) {
      state.toolCalls.delete(callId)
      try {
        session.append('tool/result', {
          turn: agent.turn,
          step: agent.step,
          message: {
            id: randomUUID(),
            role: 'user',
            content: [{
              type: 'tool-result',
              toolCallId: callId,
              content: [{ type: 'text', text: '' }],
              isError: false,
            }],
            source: { kind: 'tool', callId },
          },
        }, { surfaceOp: 'append' })
      } catch {
        // 忽略
      }
    }
    flushAssistant(payload?.usage)
    try {
      hooks.onTurnEnd?.()
    } catch {
      // 回调异常不得影响会话主流程。
    }
  }

  driver.on('message', onMessage)
  driver.on('thought', onThought)
  driver.on('tool', onTool)
  driver.on('done', onDone)

  return () => {
    driver.off('message', onMessage)
    driver.off('thought', onThought)
    driver.off('tool', onTool)
    driver.off('done', onDone)
  }
}

/**
 * 从 ACP 工具更新里取出原始参数（ACP 侧给的是对象，这里统一成 JSON 字符串）。
 *
 * @param {object} payload - 工具更新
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
 * 实测形状：{ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens,
 * thoughtTokens, totalTokens }。DSH 的 TokenUsage 把缓存读写分开计数，
 * 因此这里的 inputTokens 是「未缓存输入」，与 ACP 的同名字段语义一致。
 *
 * @param {object} usage - ACP 用量统计
 * @returns {object | undefined} DSH TokenUsage
 */
function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  const inputTokens = number(usage.inputTokens)
  const outputTokens = number(usage.outputTokens)
  const cacheReadTokens = number(usage.cachedReadTokens)
  const cacheWriteTokens = number(usage.cachedWriteTokens)
  const reasoningTokens = number(usage.thoughtTokens)
  const totalTokens = number(usage.totalTokens)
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
 * 从 ACP 工具更新里取出可显示的结果文本。
 *
 * @param {object} payload - 工具更新
 * @returns {string} 结果文本
 */
function toolResultText(payload) {
  // 实测形状：完成时带 rawOutput.output 与 content 数组（driver 已摊平到顶层）。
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
 * 把 ACP 的内容块数组拼成纯文本。
 *
 * @param {unknown[]} blocks - 内容块数组
 * @returns {string} 拼好的文本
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
