/**
 * ACP Agent 适配器：把 agy ACP 会话包装成 DSH 的 Agent 运行时。
 *
 * 职责：
 *   - 实现 DSH 的 AgentFactory（createAgent / resume / createFromData），
 *     接管内置 agent-loop 的位置。
 *   - 每个 Agent 持有一个 ACP 驱动器（agy 子进程），把 ACP 的 session/update
 *     翻译成 DSH 的 Session 事件（user/message、assistant/message、tool/call、tool/result）。
 *   - 把 DSH 的 inbox / followup / steer 语义映射为 ACP 的 prompt。
 *
 * 凭证边界：所有鉴权与工具执行都发生在 agy 进程内，本模块不接触任何凭证文件。
 */

import { randomUUID } from 'node:crypto'

/**
 * DSH 品牌化标识：把普通字符串包装成 SessionId / ToolCallId 等品牌类型。
 *
 * 运行时不做校验，这里只保证形状正确。
 *
 * @param {string} value - 原始字符串
 * @returns {string} 品牌化标识
 */
export function brand(value) {
  return value
}

/**
 * 生成一个会话标识。
 *
 * @param {string} prefix - 标识前缀
 * @returns {string} 会话标识
 */
export function newSessionId(prefix = 'agy') {
  return `${prefix}-${randomUUID()}`
}

/**
 * 一个由 ACP 驱动的 DSH Agent。
 *
 * 实现 DSH `Agent` 运行时表面（runtime-types.ts）要求的成员：
 * options / session / model / inbox / status / ctx / cancel / whenIdle /
 * runMaintenance / send / followup / steer / inject。
 */
export class AgyAgent {
  /**
   * @param {object} options - Agent 选项
   * @param {string} options.id - 会话标识
   * @param {import('./driver.mjs').AcpDriver} options.driver - ACP 驱动器
   * @param {object} options.session - DSH Session 对象
   * @param {object} options.ctx - Agent 作用域上下文
   * @param {Record<string, unknown>} [options.agentOptions] - 路由与输出控制
   */
  constructor(options) {
    this.id = options.id
    this.driver = options.driver
    this.session = options.session
    this.ctx = options.ctx
    this.options = { ...(options.agentOptions ?? {}) }
    /** @type {'idle' | 'running'} */
    this.status = 'idle'
    /** @type {Map<string, unknown>} */
    this.modelSelection = new Map()
    /** @type {Array<{content: string, target: string}>} */
    this.nextTurn = []
    /** @type {Array<{content: string, target: string}>} */
    this.nextStep = []
    /** @type {AbortController | undefined} */
    this.abort = undefined
    /** @type {Promise<void> | undefined} */
    this.idlePromise = undefined
    /** @type {number} */
    this.turn = inferLastTurn(options.session)
    /** @type {number} */
    this.step = 1
    /** @type {Array<{id: string, name: string, arguments: string}>} */
    this.pendingToolCalls = []
  }

  /**
   * Agent 自有的模型选择访问器。
   *
   * @returns {{current: () => object | undefined, select: (selection: object) => void}} 模型访问器
   */
  get model() {
    const agent = this
    return {
      current() {
        const provider = agent.options.provider
        const model = agent.options.model
        if (!provider || !model) return undefined
        return { provider, model }
      },
      select(selection) {
        agent.options.provider = selection.provider
        agent.options.model = selection.model
        if (selection.reasoningEffort !== undefined) {
          agent.options.reasoningEffort = selection.reasoningEffort
        }
        try {
          agent.session.append('model/selection', {
            provider: selection.provider,
            model: selection.model,
            ...(selection.reasoningEffort !== undefined ? { reasoningEffort: selection.reasoningEffort } : {}),
          })
        } catch {
          // 会话未挂载或只读时忽略持久化失败。
        }
        if (typeof selection?.model === 'string' && selection.model.length > 0) {
          void agent.driver?.setModel?.(selection.model).catch(() => {})
        }
      },
    }
  }

  /**
   * Agent 自有的待办队列访问器。
   *
   * @returns {object} inbox 访问器
   */
  get inbox() {
    const agent = this
    return {
      get nextTurn() {
        return agent.nextTurn.map((item) => item.message)
      },
      get nextStep() {
        return agent.nextStep.map((item) => item.message)
      },
      clear() {
        agent.nextTurn = []
        agent.nextStep = []
      },
      append(target, message) {
        const list = target === 'next-step' ? agent.nextStep : agent.nextTurn
        list.push({ message })
      },
      prepend(target, message) {
        const list = target === 'next-step' ? agent.nextStep : agent.nextTurn
        list.unshift({ message })
      },
      replace(messageId, newMessage) {
        for (const list of [agent.nextStep, agent.nextTurn]) {
          const index = list.findIndex((item) => item.message?.id === messageId)
          if (index >= 0) {
            list[index] = { message: newMessage }
            return true
          }
        }
        return false
      },
      remove(messageId) {
        for (const list of [agent.nextStep, agent.nextTurn]) {
          const index = list.findIndex((item) => item.message?.id === messageId)
          if (index >= 0) {
            list.splice(index, 1)
            return true
          }
        }
        return false
      },
      splice(target, start, deleteCount, inserted) {
        const list = target === 'next-step' ? agent.nextStep : agent.nextTurn
        const removed = list.splice(start, deleteCount, ...inserted.map((message) => ({ message })))
        return removed.map((item) => item.message)
      },
    }
  }

  /**
   * 投递一条消息到 inbox 边界。
   *
   * @param {object} message - 用户消息
   * @param {string} target - 'next-turn' 或 'next-step'
   * @param {boolean} wakeup - 是否唤醒驱动器
   */
  send(message, target, wakeup) {
    const list = target === 'next-step' ? this.nextStep : this.nextTurn
    list.push({ message })
    if (wakeup) void this.drain()
  }

  /**
   * 排队一条普通追问并唤醒驱动器。
   *
   * @param {object} message - 用户消息
   */
  followup(message) {
    this.nextTurn.push({ message })
    void this.drain()
  }

  /**
   * 提交一次转向输入。
   *
   * @param {object} message - 用户消息
   */
  steer(message) {
    this.nextStep.push({ message })
    void this.drain()
  }

  /**
   * 提交不唤醒驱动器的上下文输入。
   *
   * @param {object} message - 用户消息
   */
  inject(message) {
    this.nextStep.push({ message })
  }

  /**
   * 取消当前活动并清理待办。
   *
   * @param {unknown} cause - 取消原因
   * @param {{keepInbox?: boolean}} [options] - 取消选项
   */
  cancel(cause, options) {
    if (!options?.keepInbox) {
      this.nextTurn = []
      this.nextStep = []
    }
    if (this.abort) this.abort.abort(cause instanceof Error ? cause : new Error(String(cause)))
    void this.driver.interrupt()
    if (this.status === 'running') this.setStatus('idle')
  }

  /**
   * 等待当前活动进入静止状态。
   *
   * @returns {Promise<void>} 静止后兑现
   */
  whenIdle() {
    return this.idlePromise ?? Promise.resolve()
  }

  /**
   * 在静止阶段运行一个维护任务。
   *
   * @param {(signal: AbortSignal) => Promise<T>} task - 维护任务
   * @returns {Promise<T>} 任务结果
   */
  async runMaintenance(task) {
    const controller = new AbortController()
    try {
      return await task(controller.signal)
    } finally {
      controller.abort()
    }
  }

  /**
   * 更新 Agent 状态并广播 `agent/status`。
   *
   * @param {'idle' | 'running'} status - 新状态
   */
  setStatus(status) {
    if (this.status === status) return
    this.status = status
    try {
      this.ctx.dispatch?.('agent/status', { agent: this, status })
    } catch {
      // 状态广播失败不影响驱动器本身。
    }
  }

  /**
   * 排空 inbox：把待处理消息合并成一次 ACP 提示。
   *
   * @returns {Promise<void>} 排空完成后兑现
   */
  async drain() {
    if (this.idlePromise) return this.idlePromise
    this.idlePromise = this.runDrain().finally(() => {
      this.idlePromise = undefined
    })
    return this.idlePromise
  }

  /**
   * 实际的一次排空循环。
   *
   * @returns {Promise<void>} 完成
   */
  async runDrain() {
    while (this.nextTurn.length > 0 || this.nextStep.length > 0) {
      const batch = [...this.nextStep, ...this.nextTurn]
      this.nextStep = []
      this.nextTurn = []
      if (batch.length === 0) break

      this.turn += 1
      this.step = 1
      this.appendTurnStart()
      this.appendUserMessages(batch)
      const text = batch
        .map((item) => extractText(item.message))
        .filter((value) => value.length > 0)
        .join('\n\n')
      if (text.length === 0) {
        this.appendTurnEnd({ kind: 'completed' })
        continue
      }

      this.setStatus('running')
      const controller = new AbortController()
      this.abort = controller
      this.appendStepStart()
      try {
        const result = await this.driver.send(text, controller.signal)
        this.appendStepEnd()
        this.appendTurnEnd({ kind: 'completed' })
      } catch (error) {
        this.reportError(error)
        this.appendStepEnd()
        this.appendTurnEnd({ kind: 'error', error: { message: String(error?.message ?? error), code: 'UNKNOWN' } })
      } finally {
        this.abort = undefined
        this.setStatus('idle')
      }
    }
  }

  /**
   * 向 Session 追加一个事件；失败时静默忽略（会话可能已分离）。
   *
   * @param {string} type - 事件类型
   * @param {unknown} data - 事件数据
   * @param {object} [options] - 追加选项
   */
  append(type, data, options) {
    try {
      this.session.append(type, data, options)
    } catch {
      // 会话已分离或事件校验失败时放弃这一条。
    }
  }

  /**
   * 记录回合开始。
   */
  appendTurnStart() {
    this.append('turn/start', { turn: this.turn })
  }

  /**
   * 记录回合结束。
   *
   * @param {object} reason - 结束原因
   */
  appendTurnEnd(reason) {
    this.append('turn/end', { turn: this.turn, reason })
  }

  /**
   * 记录步骤开始。
   */
  appendStepStart() {
    this.append('step/start', { turn: this.turn, step: this.step })
  }

  /**
   * 记录步骤结束。
   */
  appendStepEnd() {
    this.append('step/end', { turn: this.turn, step: this.step })
  }

  /**
   * 把本轮认领到的用户消息落盘到 surface。
   *
   * @param {Array<{message: object}>} batch - 本轮消息批次
   */
  appendUserMessages(batch) {
    for (const item of batch) {
      const message = item?.message
      if (!message || typeof message !== 'object') continue
      this.append('user/message', {
        id: message.id ?? randomUUID(),
        role: 'user',
        content: Array.isArray(message.content) ? message.content : [],
        source: message.source ?? { kind: 'user' },
      }, { surfaceOp: 'append' })
    }
  }

  /**
   * 报告一次驱动器错误。
   *
   * @param {unknown} error - 错误
   */
  reportError(error) {
    try {
      this.ctx.dispatch?.('agent/error', { agent: this, turn: this.turn, step: this.step, error })
    } catch {
      // 错误广播失败不阻断驱动器。
    }
  }
}

/**
 * 从一条用户消息里取出纯文本。
 *
 * @param {unknown} message - 用户消息
 * @returns {string} 纯文本
 */
export function extractText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return typeof message?.text === 'string' ? message.text : ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/**
 * 从已恢复的 Session 中推断最后一次已使用的 turn 编号，避免续聊时 turn/start 撞号。
 *
 * @param {object} [session] - DSH Session 对象
 * @returns {number} 最大的 turn 编号（新会话为 0）
 */
function inferLastTurn(session) {
  const boundary = session?.getState?.('turnBoundary')
  if (typeof boundary?.lastTurn === 'number' && boundary.lastTurn >= 0) {
    return boundary.lastTurn
  }
  let maxTurn = 0
  const events = session?.log ?? session?.data?.log ?? session?.events ?? session?.data?.events
  if (events && typeof events[Symbol.iterator] === 'function') {
    for (const ev of events) {
      const t = ev?.data?.turn ?? ev?.turn
      if (typeof t === 'number' && t > maxTurn) maxTurn = t
    }
  }
  return maxTurn
}
