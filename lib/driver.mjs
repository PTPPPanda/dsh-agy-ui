/**
 * ACP 驱动器：把一个 agy ACP 会话映射成 DSH 的 Agent 运行时行为。
 *
 * 职责边界：
 *   - 拉起 `agy acp --stdio`，建立会话，发送提示，消费流式更新。
 *   - 把 ACP 更新翻译成 DSH 的 Session 事件（用户/助手/工具/思考）。
 *   - 把工具执行交给 agy 自己做（ACP 里 agy 是执行方），本插件只呈现结果。
 *
 * 凭证边界：本模块不读取、不复制任何 Antigravity 凭证文件；
 * 鉴权、工具执行、模型访问全部发生在 agy 子进程内部。
 */

import { EventEmitter } from 'node:events'
import { AcpClient, textOf } from './acp.mjs'
import { shouldApproveAgyPermission } from './permissions.mjs'

/**
 * 一个正在运行的 ACP 会话。
 *
 * 事件：
 *   - `message`：`{content, turn, step}` —— 模型可见的正文分片
 *   - `thought`：`{text, turn, step}` —— 思考轨迹片段
 *   - `tool`：`{toolCallId, name, title, status, kind, args, output, content}` —— 工具调用卡片
 *   - `plan`：`{entries, turn, step}` —— 计划条目
 *   - `title`：`{title}` —— agy 生成的会话标题
 *   - `done`：`{stopReason, turn, step}` —— 回合结束
 */
export class AcpDriver extends EventEmitter {
  /**
   * @param {object} options - 驱动器选项
   * @param {string} options.command - `agy` 可执行文件的绝对路径
   * @param {string} options.cwd - 会话工作目录（绝对路径）
   * @param {string} [options.model] - 初始模型 ID
   * @param {boolean} [options.autoApprove] - 是否自动批准权限请求
   * @param {string} [options.logFile] - agy ACP 日志文件路径
   * @param {string} [options.resumeSessionId] - 可选的待恢复外部 ACP 会话 ID
   * @param {object} [options.permissionPolicy] - 来自 DSH 权限联动映射的权限策略
   */
  constructor(options) {
    super()
    this.command = options.command
    this.cwd = options.cwd
    this.model = options.model
    this.autoApprove = options.autoApprove ?? true
    this.logFile = options.logFile
    this.resumeSessionId = typeof options.resumeSessionId === 'string' && options.resumeSessionId.trim()
      ? options.resumeSessionId.trim()
      : undefined
    this.permissionPolicy = options.permissionPolicy
    /** @type {AcpClient | undefined} */
    this.client = undefined
    /** @type {string | undefined} */
    this.sessionId = undefined
    /** 本次启动是否成功复用了持久化绑定的外部会话。 */
    this.resumed = false
    /** 正在 `session/load` 重放旧历史期间为 true，屏蔽旧事件回放。 */
    this.replayingHistory = false
    /** @type {string} */
    this.currentModeId = 'default'
    /** @type {number} */
    this.turn = 0
    /** @type {number} */
    this.step = 0
    /** @type {AbortController | undefined} */
    this.abort = undefined
    /** @type {Map<string, {title: string, kind: string, status: string}>} */
    this.toolCalls = new Map()
    /**
     * 本会话可用的模型清单（来自 session/new 的 models.availableModels）。
     * @type {Array<{id: string, label: string}>}
     */
    this.models = []
    /** @type {string | undefined} */
    this.currentModelId = undefined
    /** @type {Array<{id: string, name: string, category: string, currentValue: string, options: Array<{value: string, name: string}>}>} */
    this.configOptions = []
  }

  /**
   * 启动 agy ACP 子进程并建立（或恢复）会话。
   *
   * @returns {Promise<string>} ACP 会话 ID
   */
  async start() {
    const args = ['acp', '--stdio']
    if (this.logFile) args.push('--cli_log_file', this.logFile)
    const client = new AcpClient({
      command: this.command,
      args,
      cwd: this.cwd,
    })
    this.client = client

    client.onRequest('session/request_permission', async (params) => {
      // 工具执行由 agy 自己完成；这里依据 DSH 权限联动策略或 autoApprove 决定放行或拒绝。
      const allow = this.permissionPolicy
        ? shouldApproveAgyPermission(params, this.permissionPolicy)
        : this.autoApprove
      if (allow) {
        const allowOption = params?.options?.find((option) => option.kind === 'allow_once' || option.kind === 'allow_always')
        if (allowOption) return { outcome: { outcome: 'selected', optionId: allowOption.optionId } }
        return { outcome: { outcome: 'cancelled' } }
      }
      const rejectOption = params?.options?.find((option) => option.kind === 'reject_once' || option.kind === 'reject_always')
      if (rejectOption) return { outcome: { outcome: 'selected', optionId: rejectOption.optionId } }
      return { outcome: { outcome: 'cancelled' } }
    })

    client.onRequest('session/request_input', async () => ({ outcome: { outcome: 'cancelled' } }))

    client.on('update', (update) => this.onUpdate(update))
    client.on('error', (error) => this.emit('error', error))

    await client.start()

    let session
    this.resumed = false
    if (this.resumeSessionId) {
      this.replayingHistory = true
      try {
        session = await client.loadSession({ sessionId: this.resumeSessionId, cwd: this.cwd })
        this.sessionId = typeof session?.sessionId === 'string' && session.sessionId
          ? session.sessionId
          : this.resumeSessionId
        this.resumed = true
      } catch {
        // 远端会话已过期或不存在：优雅降级为新建会话。
        session = undefined
        this.resumed = false
      } finally {
        this.replayingHistory = false
      }
    }

    if (!session) {
      session = await client.newSession({ cwd: this.cwd })
      this.sessionId = session.sessionId
    }

    // 实测：session/new 与 session/load 直接返回可用模型、模式与配置项。
    const available = session?.models?.availableModels
    if (Array.isArray(available)) {
      this.models = available
        .filter((entry) => typeof entry?.modelId === 'string')
        .map((entry) => ({ id: entry.modelId, label: typeof entry.name === 'string' ? entry.name : entry.modelId }))
    }
    this.currentModelId = typeof session?.models?.currentModelId === 'string'
      ? session.models.currentModelId
      : undefined
    if (typeof session?.modes?.currentModeId === 'string') {
      this.currentModeId = session.modes.currentModeId
    }
    if (Array.isArray(session?.configOptions)) this.configOptions = session.configOptions

    if (this.model && this.model !== this.currentModelId) {
      try {
        await this.setModel(this.model)
      } catch {
        // 模型切换失败不阻断：agy 会用默认模型继续。
      }
    }
    if (this.permissionPolicy) {
      await this.applyPermissionPolicy(this.permissionPolicy)
    }
    return this.sessionId
  }

  /**
   * 同步 DSH 权限/计划模式策略到当前 AGY ACP 会话。
   *
   * @param {object | undefined} policy - 来自 mapToAgyPermissionPolicy 的策略
   * @returns {Promise<void>} 完成
   */
  async applyPermissionPolicy(policy) {
    this.permissionPolicy = policy
    if (!policy || !this.client || !this.sessionId) return
    const targetMode = policy.modeId
    if (typeof targetMode === 'string' && targetMode && targetMode !== this.currentModeId) {
      try {
        await this.client.setMode(this.sessionId, targetMode)
        this.currentModeId = targetMode
      } catch {
        // 模式切换失败不阻断对话；权限审批回调仍会兜底拦截。
      }
    }
  }

  /**
   * 处理一条 ACP 会话更新。
   *
   * @param {{sessionId: string, kind: string, raw: Record<string, unknown>}} update - 更新
   */
  onUpdate(update) {
    const raw = update.raw ?? {}
    if (this.replayingHistory) {
      if (update.kind === 'config_option_update' && Array.isArray(raw.configOptions)) {
        this.configOptions = raw.configOptions
      }
      return
    }
    switch (update.kind) {
      case 'agent_message_chunk': {
        const text = textOf(raw.content)
        if (text) this.emit('message', { content: text, turn: this.turn, step: this.step })
        break
      }
      case 'agent_thought_chunk': {
        const text = textOf(raw.content)
        if (text) this.emit('thought', { text, turn: this.turn, step: this.step })
        break
      }
      case 'user_message_chunk': {
        const text = textOf(raw.content)
        if (text) this.emit('message', { role: 'user', content: text, turn: this.turn, step: this.step })
        break
      }
      case 'tool_call': {
        const toolCallId = raw.toolCallId
        if (!toolCallId) break
        const record = this.toolRecord(raw, toolCallId)
        this.toolCalls.set(toolCallId, record)
        this.emit('tool', record)
        break
      }
      case 'tool_call_update': {
        const toolCallId = raw.toolCallId
        if (!toolCallId) break
        const record = this.toolRecord(raw, toolCallId)
        this.toolCalls.set(toolCallId, record)
        this.emit('tool', record)
        break
      }
      case 'session_info_update': {
        if (typeof raw.title === 'string') this.emit('title', { title: raw.title })
        break
      }
      case 'config_option_update': {
        if (Array.isArray(raw.configOptions)) this.configOptions = raw.configOptions
        break
      }
      case 'usage_update': {
        this.emit('usage', {
          used: typeof raw.used === 'number' ? raw.used : undefined,
          size: typeof raw.size === 'number' ? raw.size : undefined,
          usage: raw?._meta?.antigravity?.turnUsage,
        })
        break
      }
      case 'plan': {
        const entries = Array.isArray(raw.entries)
          ? raw.entries.map((entry) => ({
            content: typeof entry?.content === 'string' ? entry.content : '',
            priority: typeof entry?.priority === 'string' ? entry.priority : 'medium',
            status: typeof entry?.status === 'string' ? entry.status : 'pending',
          }))
          : []
        this.emit('plan', { entries, turn: this.turn, step: this.step })
        break
      }
      default:
        // 未识别的更新类型：忽略但不报错，保持向前兼容。
        break
    }
  }

  /**
   * 把一条 ACP 工具更新整理成扁平的调用记录。
   *
   * @param {Record<string, unknown>} raw - ACP update 对象
   * @param {string} toolCallId - 工具调用标识
   * @returns {object} 扁平的调用记录
   */
  toolRecord(raw, toolCallId) {
    const previous = this.toolCalls.get(toolCallId)
    return {
      toolCallId,
      name: typeof raw.name === 'string' ? raw.name : (previous?.name ?? toolCallId),
      title: typeof raw.title === 'string' ? raw.title : (previous?.title ?? toolCallId),
      kind: typeof raw.kind === 'string' ? raw.kind : (previous?.kind ?? 'other'),
      status: typeof raw.status === 'string' ? raw.status : (previous?.status ?? 'pending'),
      // 实测：rawInput / args 是对象，不是 JSON 字符串。
      args: raw.rawInput ?? raw.args ?? previous?.args,
      output: raw.rawOutput ?? previous?.output,
      content: raw.content ?? previous?.content,
      raw,
    }
  }

  /**
   * 切换本会话的模型。
   *
   * @param {string} modelId - 完整模型 ID（形如 `claude-sonnet-5-5-high`）
   * @returns {Promise<void>} 完成
   */
  async setModel(modelId) {
    const client = this.client
    if (!client || !this.sessionId) throw new Error('ACP driver is not started')
    await client.request('session/set_model', { sessionId: this.sessionId, modelId })
    this.currentModelId = modelId
    this.model = modelId
  }

  /**
   * 发送一条用户提示（纯文本或多模态内容块数组）并等待回合结束。
   *
   * @param {string | Array<object>} promptOrBlocks - 提示文本或 ACP ContentBlock[]
   * @param {AbortSignal} [signal] - 中止信号
   * @param {{permissionPolicy?: object}} [sendOptions] - 本轮附加选项
   * @returns {Promise<{stopReason: string}>} 停止原因
   */
  async send(promptOrBlocks, signal, sendOptions = {}) {
    const client = this.client
    if (!client || !this.sessionId) throw new Error('ACP driver is not started')
    if (sendOptions.permissionPolicy !== undefined) {
      await this.applyPermissionPolicy(sendOptions.permissionPolicy)
    }
    this.turn += 1
    this.step = 1
    this.abort = new AbortController()
    const onAbort = () => {
      void client.cancel(this.sessionId)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const blocks = Array.isArray(promptOrBlocks)
      ? promptOrBlocks
      : [{ type: 'text', text: String(promptOrBlocks ?? '') }]
    try {
      const result = await client.prompt(this.sessionId, blocks)
      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'end_turn'
      this.emit('done', { stopReason, usage: result?.usage, turn: this.turn, step: this.step })
      return result
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.abort = undefined
    }
  }

  /**
   * 中断当前回合。
   *
   * @returns {Promise<void>} 完成
   */
  async interrupt() {
    if (this.client && this.sessionId) await this.client.cancel(this.sessionId)
  }

  /**
   * 关闭会话并终止子进程。
   *
   * @returns {Promise<void>} 完成
   */
  async close() {
    if (this.client) {
      await this.client.close()
      this.client = undefined
    }
    this.sessionId = undefined
  }
}
