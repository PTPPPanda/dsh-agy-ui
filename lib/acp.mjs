/**
 * ACP (Agent Client Protocol) stdio 客户端 —— 纯协议实现，零第三方依赖。
 *
 * 设计约束（来自本机实测）：
 *   1. 插件目录（~/.dsh/plugins/*）无法裸解析 @deepseek-ai/* 或 @agentclientprotocol/sdk，
 *      所以这里手写 JSON-RPC 2.0 over NDJSON，不引入任何包。
 *   2. 只与本机 `agy acp --stdio` 子进程通信；不读取、不复制任何 Antigravity 凭证文件。
 *      鉴权与工具执行全部由 agy 进程自己完成。
 *
 * 协议参考：https://agentclientprotocol.com （ACP v1，JSON-RPC 2.0 over stdio）
 */

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'

/** ACP 协议版本号（对应 agentclientprotocol/sdk 的 PROTOCOL_VERSION）。 */
export const PROTOCOL_VERSION = 1

/** JSON-RPC 错误码：请求参数非法。 */
const JSONRPC_INVALID_PARAMS = -32602
/** JSON-RPC 错误码：内部错误。 */
const JSONRPC_INTERNAL_ERROR = -32603

/**
 * ACP 客户端错误：携带 JSON-RPC 错误码与原始数据。
 */
export class AcpError extends Error {
  /**
   * @param {string} message - 人类可读的失败原因
   * @param {number} code - JSON-RPC 错误码
   * @param {unknown} [data] - 远端返回的附加数据
   */
  constructor(message, code, data) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.data = data
  }
}

/**
 * 按 ACP 的 `session/update` 通知形状归一化一条更新。
 *
 * ACP 的更新是带 `sessionUpdate` 判别字段的联合类型；这里只做形状归一，
 * 不做业务语义判断，语义判断交给上层。
 *
 * @param {unknown} raw - 原始通知参数
 * @returns {{kind: string, raw: Record<string, unknown>}} 归一化后的更新
 */
function normalizeUpdate(raw) {
  const update = (raw && typeof raw === 'object' && 'update' in raw ? raw.update : raw) ?? {}
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : 'unknown'
  return { kind, raw: update }
}

/**
 * 从内容块里取出纯文本。
 *
 * ACP 的内容块可能是纯文本，也可能是带 `text` 字段的富文本块；
 * 图片等二进制块没有可显示文本。
 *
 * @param {unknown} content - ACP 内容块
 * @returns {string} 文本内容；无可用文本时返回空串
 */
function textOf(content) {
  if (!content || typeof content !== 'object') return ''
  if (content.type === 'text' && typeof content.text === 'string') return content.text
  if (typeof content.text === 'string') return content.text
  return ''
}

/**
 * ACP stdio 客户端。
 *
 * 负责：拉起 `agy acp --stdio` 子进程、JSON-RPC 握手、请求/通知路由、
 * 会话建立、提示发送与流式更新消费。
 *
 * 事件：
 *   - `update`：收到 `session/update` 通知，载荷 `{ sessionId, kind, raw }`
 *   - `error`：客户端内部错误
 *   - `exit`：子进程退出，载荷 `{ code, signal }`
 */
export class AcpClient extends EventEmitter {
  /**
   * @param {object} options - 客户端选项
   * @param {string} options.command - `agy` 可执行文件的绝对路径
   * @param {string[]} [options.args] - 传给 `agy` 的参数
   * @param {string} [options.cwd] - 子进程工作目录
   * @param {Record<string,string>} [options.env] - 追加的环境变量
   */
  constructor(options) {
    super()
    this.command = options.command
    this.args = options.args ?? []
    this.cwd = options.cwd
    this.env = options.env ?? {}
    /** @type {import('node:child_process').ChildProcess | undefined} */
    this.child = undefined
    /** @type {number} */
    this.nextId = 1
    /** @type {Map<number, {resolve: Function, reject: Function}>} */
    this.pending = new Map()
    /** @type {Map<string, Function>} */
    this.requestHandlers = new Map()
    /** @type {Map<string, Function>} */
    this.notificationHandlers = new Map()
    /** @type {boolean} */
    this.closed = false
    /** @type {string | undefined} */
    this.protocolVersion = undefined
    /** @type {string | undefined} */
    this.agentName = undefined
  }

  /**
   * 启动子进程并完成 ACP `initialize` 握手。
   *
   * @returns {Promise<{protocolVersion: number, agentCapabilities: unknown}>} 初始化结果
   */
  async start() {
    if (this.child) throw new Error('ACP client already started')
    this.child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    this.child.on('error', (error) => {
      this.failAll(error)
      this.emit('error', error)
    })
    this.child.on('exit', (code, signal) => {
      this.closed = true
      this.failAll(new Error(`agy acp exited (code=${code}, signal=${signal})`))
      this.emit('exit', { code, signal })
    })
    // agy 的日志/告警会写到 stderr；消费掉避免管道写满导致进程卡死。
    this.child.stderr?.on('data', () => {})

    const reader = createInterface({ input: this.child.stdout, crlfDelay: Number.POSITIVE_INFINITY })
    reader.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        this.dispatch(JSON.parse(trimmed))
      } catch (error) {
        this.emit('error', new Error(`invalid ACP JSON-RPC frame: ${String(error)}`))
      }
    })

    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    })
    this.protocolVersion = typeof result?.protocolVersion === 'number' ? result.protocolVersion : PROTOCOL_VERSION
    this.agentName = typeof result?.agentInfo?.name === 'string' ? result.agentInfo.name : undefined
    return result
  }

  /**
   * 发送一条 JSON-RPC 请求并等待响应。
   *
   * @param {string} method - 方法名
   * @param {unknown} params - 请求参数
   * @param {AbortSignal} [signal] - 中止信号
   * @returns {Promise<unknown>} 响应结果
   */
  request(method, params, signal) {
    if (this.closed || !this.child) {
      return Promise.reject(new AcpError(`ACP client is not running (method ${method})`, JSONRPC_INTERNAL_ERROR))
    }
    const id = this.nextId++
    const payload = { jsonrpc: '2.0', id, method, params }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject }
      this.pending.set(id, entry)
      if (signal) {
        const onAbort = () => {
          if (!this.pending.has(id)) return
          this.pending.delete(id)
          reject(new AcpError(`ACP request "${method}" aborted`, JSONRPC_INTERNAL_ERROR))
          this.notify('session/cancel', { sessionId: undefined, reason: 'cancelled' }).catch(() => {})
        }
        signal.addEventListener('abort', onAbort, { once: true })
        entry.cleanup = () => signal.removeEventListener('abort', onAbort)
      }
      this.write(payload)
    })
  }

  /**
   * 发送一条 JSON-RPC 通知（无响应）。
   *
   * @param {string} method - 方法名
   * @param {unknown} params - 通知参数
   * @returns {Promise<void>} 写入完成
   */
  async notify(method, params) {
    if (this.closed || !this.child) throw new AcpError('ACP client is not running', JSONRPC_INTERNAL_ERROR)
    this.write({ jsonrpc: '2.0', method, params })
  }

  /**
   * 注册一条客户端侧请求处理器（例如 `session/request_permission`）。
   *
   * @param {string} method - 方法名
   * @param {(params: any) => unknown} handler - 处理器
   */
  onRequest(method, handler) {
    this.requestHandlers.set(method, handler)
  }

  /**
   * 注册一条客户端侧通知处理器。
   *
   * @param {string} method - 方法名
   * @param {(params: any) => void} handler - 处理器
   */
  onNotification(method, handler) {
    this.notificationHandlers.set(method, handler)
  }

  /**
   * 建立一个新会话。
   *
   * @param {object} options - 会话选项
   * @param {string} options.cwd - 会话工作目录（绝对路径）
   * @param {string[]} [options.additionalDirectories] - 额外工作目录
   * @returns {Promise<{sessionId: string, modes?: unknown, meta?: unknown}>} 会话信息
   */
  async newSession(options) {
    const params = { cwd: options.cwd, mcpServers: [] }
    if (options.additionalDirectories?.length) params.additionalDirectories = options.additionalDirectories
    return this.request('session/new', params)
  }

  /**
   * 尝试恢复已有的 ACP 会话。
   *
   * @param {object} options - 恢复选项
   * @param {string} options.sessionId - 已有 ACP 会话 ID
   * @param {string} options.cwd - 会话工作目录（绝对路径）
   * @param {string[]} [options.additionalDirectories] - 额外工作目录
   * @returns {Promise<{sessionId?: string, models?: unknown, modes?: unknown, configOptions?: unknown}>} 会话信息
   */
  async loadSession(options) {
    const params = {
      sessionId: options.sessionId,
      cwd: options.cwd,
      mcpServers: [],
    }
    if (options.additionalDirectories?.length) params.additionalDirectories = options.additionalDirectories
    return this.request('session/load', params)
  }

  /**
   * 切换会话运行模式（实测 agy 支持 `default` / `accept-edits` / `plan`）。
   *
   * @param {string} sessionId - 会话标识
   * @param {string} modeId - 模式标识
   * @returns {Promise<unknown>} 响应结果
   */
  async setMode(sessionId, modeId) {
    return this.request('session/set_mode', { sessionId, modeId })
  }

  /**
   * 向会话发送一条提示（支持文本与多模态图片块）。
   *
   * @param {string} sessionId - 会话标识
   * @param {Array<{type: string, text?: string, data?: string, mimeType?: string, uri?: string}>} prompt - 提示内容块
   * @returns {Promise<{stopReason: string}>} 停止原因
   */
  async prompt(sessionId, prompt) {
    return this.request('session/prompt', { sessionId, prompt })
  }

  /**
   * 中断一个正在运行的会话。
   *
   * @param {string} sessionId - 会话标识
   * @returns {Promise<void>} 完成
   */
  async cancel(sessionId) {
    try {
      await this.notify('session/cancel', { sessionId })
    } catch {
      // 中断失败不致命：本地 turn 状态机仍会自行收敛。
    }
  }

  /**
   * 关闭连接并终止子进程。
   *
   * @returns {Promise<void>} 完成
   */
  async close() {
    if (this.closed && !this.child) return
    this.closed = true
    const child = this.child
    this.child = undefined
    this.failAll(new Error('ACP client closed'))
    if (child) {
      child.stdin?.end()
      child.kill()
    }
  }

  /**
   * 把一帧 JSON-RPC 写入子进程 stdin。
   *
   * @param {unknown} payload - 待写帧
   */
  write(payload) {
    const child = this.child
    if (!child?.stdin || child.stdin.destroyed) return
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`)
    } catch (error) {
      this.emit('error', error)
    }
  }

  /**
   * 分发一帧 JSON-RPC 消息。
   *
   * @param {any} message - 解析后的消息
   */
  dispatch(message) {
    if (!message || typeof message !== 'object') return
    if (Array.isArray(message)) {
      for (const item of message) this.dispatch(item)
      return
    }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      entry.cleanup?.()
      if (message.error) {
        const error = new AcpError(
          message.error.message ?? `ACP request failed (${message.error.code ?? 'unknown'})`,
          typeof message.error.code === 'number' ? message.error.code : JSONRPC_INTERNAL_ERROR,
          message.error.data,
        )
        entry.reject(error)
      } else {
        entry.resolve(message.result)
      }
      return
    }
    if (message.method !== undefined && message.id !== undefined) {
      // 远端发来的请求：交给注册的处理器。
      const handler = this.requestHandlers.get(message.method)
      if (!handler) {
        this.write({ jsonrpc: '2.0', id: message.id, error: { code: JSONRPC_INVALID_PARAMS, message: `unhandled method ${message.method}` } })
        return
      }
      void Promise.resolve()
        .then(() => handler(message.params))
        .then((result) => {
          this.write({ jsonrpc: '2.0', id: message.id, result: result ?? {} })
        })
        .catch((error) => {
          this.write({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: JSONRPC_INTERNAL_ERROR, message: String(error?.message ?? error) },
          })
        })
      return
    }
    if (message.method !== undefined) {
      if (message.method === 'session/update') {
        const { kind, raw } = normalizeUpdate(message.params)
        this.emit('update', { sessionId: message.params?.sessionId, kind, raw })
        return
      }
      const handler = this.notificationHandlers.get(message.method)
      if (handler) {
        void Promise.resolve()
          .then(() => handler(message.params))
          .catch((error) => this.emit('error', error))
      }
    }
  }

  /**
   * 让所有在途请求失败。
   *
   * @param {unknown} reason - 失败原因
   */
  failAll(reason) {
    for (const [, entry] of this.pending) {
      entry.cleanup?.()
      entry.reject(reason instanceof Error ? reason : new Error(String(reason)))
    }
    this.pending.clear()
  }
}

export { textOf }
