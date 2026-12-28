/**
 * Codex App Server 驱动器 —— 纯 stdio JSON-RPC 2.0 实现，零第三方依赖。
 *
 * 职责边界：
 *   - 通过本机官方 `@openai/codex` CLI 的 `codex app-server` 子进程驱动 ChatGPT Plus 订阅；
 *   - 对齐 `AcpDriver` 接口（`start / send / setModel / interrupt / close` 及
 *     `message / thought / tool / usage / rateLimits / done / error` 事件）；
 *   - 提供官方 `model/list` 与 `account/rateLimits/read` 查询，支持复用活跃进程或按需短查询。
 *
 * 合规与凭证边界：
 *   - 严禁读取、复制或解析 `~/.codex/auth.json` 等任何凭证文件；
 *   - 强制 `--forced-login-method chatgpt -c model_provider=openai`，鉴权、模型推理、
 *     工具执行与额度查询全部由本机官方 `codex` 子进程完成。
 */

import { execFile, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { shouldApproveCodexCommand } from './permissions.mjs'

/** JSON-RPC 错误码：参数无效。 */
const JSONRPC_INVALID_PARAMS = -32602
/** JSON-RPC 错误码：内部错误。 */
const JSONRPC_INTERNAL_ERROR = -32603

/**
 * 根据平台架构返回 `@openai/codex` 的原生二进制相对路径候选。
 *
 * @returns {Array<{pkg: string, triple: string, bin: string}>} 候选列表
 */
function nativeBinarySpecs() {
  if (process.platform === 'win32') {
    const isArm = process.arch === 'arm64'
    return [
      {
        pkg: isArm ? '@openai/codex-win32-arm64' : '@openai/codex-win32-x64',
        triple: isArm ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc',
        bin: 'codex.exe',
      },
    ]
  }
  if (process.platform === 'darwin') {
    const isArm = process.arch === 'arm64'
    return [
      {
        pkg: isArm ? '@openai/codex-darwin-arm64' : '@openai/codex-darwin-x64',
        triple: isArm ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin',
        bin: 'codex',
      },
    ]
  }
  const isArm = process.arch === 'arm64'
  return [
    {
      pkg: isArm ? '@openai/codex-linux-arm64' : '@openai/codex-linux-x64',
      triple: isArm ? 'aarch64-unknown-linux-musl' : 'x86_64-unknown-linux-musl',
      bin: 'codex',
    },
  ]
}

/**
 * 从给定 npm prefix 目录尝试定位 `@openai/codex` 原生可执行二进制（避免 Windows cmd/node 嵌套孤儿进程）。
 *
 * @param {string} baseDir - npm 全局目录或 shim 所在目录
 * @returns {string | undefined} 原生二进制绝对路径
 */
function findNativeBinaryFromPrefix(baseDir) {
  if (!baseDir) return undefined
  const specs = nativeBinarySpecs()
  for (const spec of specs) {
    const candidates = [
      join(baseDir, 'node_modules', '@openai', 'codex', 'node_modules', spec.pkg, 'vendor', spec.triple, 'bin', spec.bin),
      join(baseDir, 'node_modules', spec.pkg, 'vendor', spec.triple, 'bin', spec.bin),
      join(baseDir, 'node_modules', '@openai', 'codex', 'vendor', spec.triple, 'bin', spec.bin),
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * 解析本机 `codex` 可执行文件路径。
 *
 * 优先级：
 *   1. 若传入了具体路径：若为 `.cmd`/`.bat` 且同目录下能解析到原生 `codex.exe`，优先返回原生 `.exe`；
 *      否则原样使用。
 *   2. 自动探测本机全局 npm 目录下的原生 `codex.exe`（Windows）或 `codex`（macOS/Linux）。
 *   3. 回退到全局 npm 目录下的 `codex.cmd` 或 PATH 中的 `codex`。
 *
 * @param {string} [configuredPath] - 插件配置中的 codexPath
 * @returns {string} 可执行路径或命令名
 */
export function resolveCodexCommand(configuredPath) {
  const raw = typeof configuredPath === 'string' ? configuredPath.trim() : ''
  if (raw) {
    const lower = raw.toLowerCase()
    if (process.platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'))) {
      const nativeFromShim = findNativeBinaryFromPrefix(dirname(resolve(raw)))
      if (nativeFromShim) return nativeFromShim
    }
    if (existsSync(raw)) return raw
    return raw
  }

  const npmDirs = []
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
    npmDirs.push(join(appData, 'npm'))
  }
  if (process.env.NPM_CONFIG_PREFIX) npmDirs.push(process.env.NPM_CONFIG_PREFIX)

  const pathEntries = String(process.env.PATH ?? '')
    .split(process.platform === 'win32' ? ';' : ':')
    .map((entry) => entry.trim())
    .filter(Boolean)

  for (const dir of [...npmDirs, ...pathEntries]) {
    const native = findNativeBinaryFromPrefix(dir)
    if (native) return native
  }

  if (process.platform === 'win32') {
    for (const dir of [...npmDirs, ...pathEntries]) {
      for (const name of ['codex.exe', 'codex.cmd']) {
        const candidate = join(dir, name)
        if (existsSync(candidate)) return candidate
      }
    }
    return 'codex.cmd'
  }
  return 'codex'
}

/**
 * 为 `codex app-server` 构造子进程启动参数。
 *
 * @param {string} command - 解析后的可执行路径
 * @param {string[]} appServerArgs - 传给 `codex app-server` 的参数
 * @returns {{file: string, args: string[], isCmdWrapper: boolean}} spawn 参数
 */
function buildSpawnSpec(command, appServerArgs) {
  const ext = extname(command).toLowerCase()
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    const comspec = process.env.ComSpec || 'cmd.exe'
    return {
      file: comspec,
      args: ['/d', '/s', '/c', command, ...appServerArgs],
      isCmdWrapper: true,
    }
  }
  return {
    file: command,
    args: appServerArgs,
    isCmdWrapper: false,
  }
}

/**
 * Codex App Server JSON-RPC 错误。
 */
export class CodexRpcError extends Error {
  /**
   * @param {string} message - 错误说明
   * @param {number} code - JSON-RPC 错误码
   * @param {unknown} [data] - 附加数据
   */
  constructor(message, code, data) {
    super(message)
    this.name = 'CodexRpcError'
    this.code = code
    this.data = data
  }
}

/**
 * 底层 Codex App Server stdio JSON-RPC 2.0 客户端。
 */
export class CodexRpcClient extends EventEmitter {
  /**
   * @param {object} options - 选项
   * @param {string} [options.command] - `codex` 可执行路径
   * @param {string[]} [options.args] - 启动参数
   * @param {string} [options.cwd] - 工作目录
   * @param {boolean} [options.ultrafast] - 是否启用 `--enable ultrafast_mode`
   * @param {Record<string, string>} [options.env] - 追加环境变量
   */
  constructor(options = {}) {
    super()
    this.command = resolveCodexCommand(options.command)
    this.ultrafast = Boolean(options.ultrafast)
    this.args = options.args ?? [
      'app-server',
      '--forced-login-method',
      'chatgpt',
      '-c',
      'model_provider=openai',
      ...(this.ultrafast ? ['--enable', 'ultrafast_mode'] : []),
    ]
    this.cwd = options.cwd || process.cwd()
    this.env = options.env ?? {}
    /** @type {import('node:child_process').ChildProcess | undefined} */
    this.child = undefined
    this.isCmdWrapper = false
    this.nextId = 1
    /** @type {Map<number, {resolve: Function, reject: Function, cleanup?: () => void}>} */
    this.pending = new Map()
    /** @type {Map<string, Function>} */
    this.requestHandlers = new Map()
    /** @type {Map<string, Function>} */
    this.notificationHandlers = new Map()
    this.closed = false
    this.userAgent = undefined
  }

  /**
   * 拉起 `codex app-server` 并完成 `initialize` + `initialized` 握手。
   *
   * @param {AbortSignal} [signal] - 短查询的总超时也覆盖握手阶段
   * @returns {Promise<object>} initialize 响应结果
   */
  async start(signal) {
    if (this.child) throw new Error('Codex RPC client already started')
    const spec = buildSpawnSpec(this.command, this.args)
    this.isCmdWrapper = spec.isCmdWrapper
    this.child = spawn(spec.file, spec.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    this.child.on('error', (error) => {
      this.failAll(error)
      this.emit('error', error)
    })
    this.child.stdin.on('error', (error) => this.failAll(error))
    this.child.on('exit', (code, signal) => {
      this.closed = true
      this.failAll(new Error(`codex app-server exited (code=${code}, signal=${signal})`))
      this.emit('exit', { code, signal })
    })
    // 消费 stderr，防止管道缓冲区满导致子进程阻塞。
    this.child.stderr?.on('data', () => {})

    const reader = createInterface({ input: this.child.stdout, crlfDelay: Number.POSITIVE_INFINITY })
    reader.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        this.dispatch(JSON.parse(trimmed))
      } catch (error) {
        this.emit('error', new Error(`invalid Codex JSON-RPC frame: ${String(error)}`))
      }
    })

    const result = await this.request('initialize', {
      clientInfo: {
        name: 'dsh-agy-ui',
        version: '1.0.0',
      },
      capabilities: {
        experimentalApi: true,
      },
    }, signal)
    this.userAgent = typeof result?.userAgent === 'string' ? result.userAgent : undefined
    await this.notify('initialized')
    return result
  }

  /**
   * 发送 JSON-RPC 请求并等待响应。
   *
   * @param {string} method - 方法名
   * @param {unknown} [params] - 参数
   * @param {AbortSignal} [signal] - 中止信号
   * @returns {Promise<any>} 响应结果
   */
  request(method, params, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (this.closed || !this.child) {
      return Promise.reject(new CodexRpcError(`Codex RPC client is not running (method ${method})`, JSONRPC_INTERNAL_ERROR))
    }
    const id = this.nextId++
    const payload = params === undefined
      ? { jsonrpc: '2.0', id, method }
      : { jsonrpc: '2.0', id, method, params }
    return new Promise((resolvePromise, rejectPromise) => {
      const entry = { resolve: resolvePromise, reject: rejectPromise }
      this.pending.set(id, entry)
      if (signal) {
        const onAbort = () => {
          if (!this.pending.has(id)) return
          this.pending.delete(id)
          rejectPromise(new CodexRpcError(`Codex request "${method}" aborted`, JSONRPC_INTERNAL_ERROR))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        entry.cleanup = () => signal.removeEventListener('abort', onAbort)
      }
      this.write(payload)
    })
  }

  /**
   * 发送 JSON-RPC 通知（无响应）。
   *
   * @param {string} method - 方法名
   * @param {unknown} [params] - 参数
   * @returns {Promise<void>} 完成
   */
  async notify(method, params) {
    if (this.closed || !this.child) {
      throw new CodexRpcError('Codex RPC client is not running', JSONRPC_INTERNAL_ERROR)
    }
    const payload = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params }
    this.write(payload)
  }

  /**
   * 注册服务端发起请求的处理器（如审批回调）。
   *
   * @param {string} method - 方法名
   * @param {(params: any) => unknown} handler - 处理器
   */
  onRequest(method, handler) {
    this.requestHandlers.set(method, handler)
  }

  /**
   * 注册服务端通知处理器。
   *
   * @param {string} method - 方法名
   * @param {(params: any) => void} handler - 处理器
   */
  onNotification(method, handler) {
    this.notificationHandlers.set(method, handler)
  }

  /**
   * 关闭连接并彻底终止 `codex app-server` 子进程（无残留进程）。
   *
   * @returns {Promise<void>} 完成
   */
  async close() {
    if (this.closed && !this.child) return
    this.closed = true
    const child = this.child
    this.child = undefined
    this.failAll(new Error('Codex RPC client closed'))
    if (!child) return

    try {
      child.stdin?.end()
    } catch {
      // 忽略关闭 stdin 失败。
    }

    const pid = child.pid
    if (this.isCmdWrapper && process.platform === 'win32' && typeof pid === 'number' && pid > 0) {
      await new Promise((done) => {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => done())
      })
      return
    }

    try {
      child.kill()
    } catch {
      // 忽略已退出进程。
    }
  }

  /**
   * 写入一帧 NDJSON 到子进程 stdin。
   *
   * @param {unknown} payload - JSON-RPC 消息对象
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
   * 分发收到的 JSON-RPC 消息。
   *
   * @param {any} message - 解析后的消息
   */
  dispatch(message) {
    if (!message || typeof message !== 'object') return
    if (Array.isArray(message)) {
      for (const item of message) this.dispatch(item)
      return
    }
    // 响应帧
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      entry.cleanup?.()
      if (message.error) {
        entry.reject(new CodexRpcError(
          message.error.message ?? `Codex RPC failed (${message.error.code ?? 'unknown'})`,
          typeof message.error.code === 'number' ? message.error.code : JSONRPC_INTERNAL_ERROR,
          message.error.data,
        ))
      } else {
        entry.resolve(message.result)
      }
      return
    }
    // 服务端发起的请求（带 id 与 method）
    if (message.method !== undefined && message.id !== undefined) {
      const handler = this.requestHandlers.get(message.method)
      if (!handler) {
        this.write({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: JSONRPC_INVALID_PARAMS, message: `unhandled method ${message.method}` },
        })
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
    // 服务端通知（仅带 method）
    if (message.method !== undefined) {
      this.emit('notification', { method: message.method, params: message.params })
      const handler = this.notificationHandlers.get(message.method)
      if (handler) {
        void Promise.resolve()
          .then(() => handler(message.params))
          .catch((error) => this.emit('error', error))
      }
    }
  }

  /**
   * 拒绝所有在途请求。
   *
   * @param {unknown} reason - 失败原因
   */
  failAll(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    for (const [, entry] of this.pending) {
      entry.cleanup?.()
      entry.reject(err)
    }
    this.pending.clear()
  }
}

/**
 * 把 Codex `item/started` 或 `item/completed` 中的工具类 item 归一化为与 AcpDriver 一致的 tool 事件载荷。
 *
 * @param {any} item - ThreadItem
 * @param {boolean} completed - 是否来自 `item/completed`
 * @returns {object | undefined} 归一化工具记录；非工具类 item 返回 undefined
 */
function normalizeCodexToolItem(item, completed) {
  if (!item || typeof item !== 'object' || typeof item.id !== 'string') return undefined
  const type = item.type
  if (type === 'commandExecution') {
    const rawStatus = String(item.status ?? (completed ? 'completed' : 'inProgress'))
    const status = mapCodexToolStatus(rawStatus, completed)
    const commandText = typeof item.command === 'string' ? item.command : ''
    const outputText = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : ''
    const exitSuffix = completed && typeof item.exitCode === 'number' && item.exitCode !== 0
      ? `\n[exitCode=${item.exitCode}]`
      : ''
    return {
      toolCallId: item.id,
      name: 'shell',
      title: commandText || 'shell',
      kind: 'execute',
      status,
      args: { command: commandText, cwd: item.cwd },
      output: { output: `${outputText}${exitSuffix}`, exitCode: item.exitCode },
      content: outputText ? [{ type: 'text', text: `${outputText}${exitSuffix}` }] : undefined,
      raw: item,
    }
  }
  if (type === 'fileChange') {
    const rawStatus = String(item.status ?? (completed ? 'completed' : 'inProgress'))
    const status = mapCodexToolStatus(rawStatus, completed)
    const changes = Array.isArray(item.changes) ? item.changes : []
    const paths = changes.map((c) => c?.path).filter(Boolean)
    const summary = paths.length > 0 ? `Updated: ${paths.join(', ')}` : 'fileChange'
    return {
      toolCallId: item.id,
      name: 'file_change',
      title: paths[0] || 'file_change',
      kind: 'edit',
      status,
      args: { changes: paths },
      output: { output: summary },
      content: [{ type: 'text', text: summary }],
      raw: item,
    }
  }
  if (type === 'mcpToolCall') {
    const rawStatus = String(item.status ?? (completed ? 'completed' : 'inProgress'))
    const status = mapCodexToolStatus(rawStatus, completed)
    const name = item.server ? `${item.server}.${item.tool}` : (item.tool || 'mcp_tool')
    const errorMsg = item.error?.message ?? (typeof item.error === 'string' ? item.error : '')
    const resultText = errorMsg
      || (Array.isArray(item.result?.content)
        ? item.result.content.map((c) => c?.text ?? '').filter(Boolean).join('\n')
        : (item.result ? JSON.stringify(item.result) : ''))
    return {
      toolCallId: item.id,
      name,
      title: name,
      kind: 'mcp',
      status,
      args: item.arguments ?? {},
      output: { output: resultText },
      content: resultText ? [{ type: 'text', text: resultText }] : undefined,
      raw: item,
    }
  }
  if (type === 'dynamicToolCall') {
    const rawStatus = String(item.status ?? (completed ? 'completed' : 'inProgress'))
    const status = mapCodexToolStatus(rawStatus, completed)
    const name = item.namespace ? `${item.namespace}.${item.tool}` : (item.tool || 'tool')
    const resultText = Array.isArray(item.contentItems)
      ? item.contentItems.map((c) => c?.text ?? '').filter(Boolean).join('\n')
      : ''
    return {
      toolCallId: item.id,
      name,
      title: name,
      kind: 'other',
      status,
      args: item.arguments ?? {},
      output: { output: resultText },
      content: resultText ? [{ type: 'text', text: resultText }] : undefined,
      raw: item,
    }
  }
  if (type === 'webSearch') {
    const query = typeof item.query === 'string' ? item.query : ''
    return {
      toolCallId: item.id,
      name: 'web_search',
      title: query || 'web_search',
      kind: 'search',
      status: completed ? 'completed' : 'in_progress',
      args: { query },
      output: { output: query ? `Searched: ${query}` : 'web_search completed' },
      content: query ? [{ type: 'text', text: `Searched: ${query}` }] : undefined,
      raw: item,
    }
  }
  if (type === 'collabAgentToolCall') {
    const rawStatus = String(item.status ?? (completed ? 'completed' : 'inProgress'))
    const status = mapCodexToolStatus(rawStatus, completed)
    const name = typeof item.tool === 'string' ? item.tool : 'collab_agent'
    return {
      toolCallId: item.id,
      name,
      title: name,
      kind: 'other',
      status,
      args: { prompt: item.prompt, model: item.model },
      output: { output: status },
      raw: item,
    }
  }
  if (type === 'imageView') {
    const pathText = typeof item.path === 'string' ? item.path : ''
    return {
      toolCallId: item.id,
      name: 'image_view',
      title: pathText || 'image_view',
      kind: 'read',
      status: completed ? 'completed' : 'in_progress',
      args: { path: pathText },
      output: { output: pathText },
      content: pathText ? [{ type: 'text', text: pathText }] : undefined,
      raw: item,
    }
  }
  return undefined
}

/**
 * 把 Codex 状态值归一化成与 router.mjs 兼容的状态枚举。
 *
 * @param {string} rawStatus - Codex 原始状态
 * @param {boolean} completed - 是否来自 `item/completed`
 * @returns {string} 归一化状态
 */
function mapCodexToolStatus(rawStatus, completed) {
  const lower = String(rawStatus ?? '').toLowerCase()
  if (lower === 'completed' || lower === 'applied' || lower === 'succeeded') return 'completed'
  if (lower === 'failed' || lower === 'error') return 'failed'
  if (lower === 'declined' || lower === 'rejected') return 'rejected'
  if (lower === 'cancelled' || lower === 'canceled' || lower === 'interrupted') return 'cancelled'
  return completed ? 'completed' : 'in_progress'
}

/**
 * 把 Codex `model/list` 返回的原始条目列表转换为 `{ id, label }` 清单。
 *
 * @param {any} result - `model/list` 的响应结果
 * @returns {Array<{id: string, label: string, isDefault?: boolean}>} 模型清单
 */
export function parseCodexModels(result) {
  const entries = Array.isArray(result?.data) ? result.data : []
  return entries
    .filter((entry) => entry && typeof entry.id === 'string' && entry.id.length > 0 && !entry.hidden)
    .map((entry) => ({
      id: entry.id,
      label: typeof entry.displayName === 'string' && entry.displayName ? entry.displayName : entry.id,
      ...(entry.isDefault ? { isDefault: true } : {}),
    }))
}

/**
 * 把 Codex `account/rateLimits/read` 或 `account/rateLimits/updated` 载荷解析为统一额度分组。
 *
 * @param {any} payload - 原始响应或通知载荷
 * @param {{threshold?: number, fetchedAt?: number}} [options] - 解析选项
 * @returns {object} 归一化分组（与 `lib/usage.mjs` 的 group 结构完全一致）
 */
export function parseCodexRateLimits(payload, options = {}) {
  const threshold = typeof options.threshold === 'number' && Number.isFinite(options.threshold)
    ? Math.max(0, Math.min(1, options.threshold))
    : 0.2
  const fetchedAt = typeof options.fetchedAt === 'number' ? options.fetchedAt : Date.now()
  const rl = payload?.rateLimits ?? payload?.rateLimitsByLimitId?.codex ?? payload
  if (!rl || typeof rl !== 'object') {
    throw new Error('codex rateLimits payload is empty')
  }

  const buckets = []
  const appendWindow = (win, fallbackKey) => {
    if (!win || typeof win !== 'object') return
    const used = typeof win.usedPercent === 'number' && Number.isFinite(win.usedPercent)
      ? win.usedPercent
      : undefined
    if (used === undefined) return
    const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - used)))
    const remainingFraction = remainingPercent / 100
    const mins = typeof win.windowDurationMins === 'number' ? win.windowDurationMins : undefined
    let window = 'other'
    let name = fallbackKey
    if (mins !== undefined && mins <= 360) {
      window = '5h'
      name = '5-Hour Limit Remaining'
    } else if (mins !== undefined && mins >= 1440) {
      window = 'weekly'
      name = 'Weekly Limit Remaining'
    } else if (fallbackKey === 'primary') {
      window = '5h'
      name = '5-Hour Limit Remaining'
    } else if (fallbackKey === 'secondary') {
      window = 'weekly'
      name = 'Weekly Limit Remaining'
    }
    const resetTime = typeof win.resetsAt === 'number' && Number.isFinite(win.resetsAt) && win.resetsAt > 0
      ? new Date(win.resetsAt * 1000).toISOString()
      : ''
    buckets.push({
      id: `codex-${window}`,
      name,
      description: '',
      window,
      remainingFraction,
      remainingPercent,
      resetTime,
      low: remainingFraction < threshold,
    })
  }

  appendWindow(rl.primary, 'primary')
  appendWindow(rl.secondary, 'secondary')

  if (buckets.length === 0) {
    throw new Error('codex rateLimits returned no quota windows')
  }

  const minRemainingFraction = Math.min(...buckets.map((b) => b.remainingFraction))
  const planType = typeof rl.planType === 'string' && rl.planType ? rl.planType : 'plus'
  const planLabel = planType.charAt(0).toUpperCase() + planType.slice(1)

  return {
    source: 'codex',
    fetchedAt,
    planType,
    name: `ChatGPT ${planLabel} (Codex)`,
    description: 'OpenAI Codex CLI (ChatGPT Plus OAuth)',
    minRemainingFraction,
    minRemainingPercent: Math.round(minRemainingFraction * 100),
    hasLowQuota: buckets.some((b) => b.low),
    buckets,
  }
}

/**
 * 一个正在运行的 Codex App Server 会话驱动器。
 *
 * 接口与 `AcpDriver` 完全对齐：
 *   - 方法：`start / send / setModel / interrupt / close / readRateLimits / listModels`
 *   - 事件：`message / thought / tool / usage / rateLimits / done / error`
 */
export class CodexDriver extends EventEmitter {
  /**
   * @param {object} options - 驱动器选项
   * @param {string} [options.command] - `codex` 可执行路径（留空则自动探测）
   * @param {string} options.cwd - 会话工作目录（绝对路径）
   * @param {string} [options.model] - 初始模型 ID
   * @param {boolean} [options.autoApprove] - 是否自动批准权限请求
   * @param {string} [options.resumeThreadId] - 可选的待恢复外部 Codex threadId
   * @param {boolean} [options.ephemeral] - 新建 thread 是否为临时会话（启用持久化续聊时需设为 false）
   * @param {object} [options.permissionPolicy] - 来自 DSH 权限联动映射的权限策略
   * @param {boolean} [options.ultrafast] - 是否启用 Codex 极速模式（ultrafast_mode + serviceTier: fast）
   */
  constructor(options) {
    super()
    this.command = resolveCodexCommand(options.command)
    this.cwd = options.cwd || process.cwd()
    this.model = options.model
    this.autoApprove = options.autoApprove ?? true
    this.resumeThreadId = typeof options.resumeThreadId === 'string' && options.resumeThreadId.trim()
      ? options.resumeThreadId.trim()
      : undefined
    this.ephemeral = options.ephemeral ?? false
    this.permissionPolicy = options.permissionPolicy
    this.ultrafast = Boolean(options.ultrafast)
    /** 本次启动是否成功复用了持久化绑定的 thread。 */
    this.resumed = false
    /** 上一次发送给 Codex 的协作模式（用于检测 plan ↔ default 切换）。 */
    this.lastPlanMode = false
    /** 上一次发送给 Codex 的 serviceTier（用于动态关闭极速模式时切回 default）。 */
    this.lastUltrafast = this.ultrafast
    /** @type {CodexRpcClient | undefined} */
    this.client = undefined
    /** @type {string | undefined} */
    this.threadId = undefined
    /** @type {string | undefined} */
    this.sessionId = undefined
    /** @type {number} */
    this.turn = 0
    /** @type {number} */
    this.step = 0
    /** @type {string | undefined} */
    this.currentModelId = options.model
    /** @type {Array<{id: string, label: string}>} */
    this.models = []
    /** @type {object | undefined} */
    this.latestRateLimits = undefined
    /** @type {object | undefined} */
    this.latestUsage = undefined
    /** @type {string | undefined} */
    this.activeTurnId = undefined
    /** @type {{resolve: Function, reject: Function} | undefined} */
    this.activeTurnWaiter = undefined
    /** @type {Set<string>} */
    this.streamedAgentItemIds = new Set()
  }

  /**
   * 启动 `codex app-server` 子进程并建立（或恢复）thread。
   *
   * @returns {Promise<string>} threadId
   */
  async start() {
    const client = new CodexRpcClient({
      command: this.command,
      cwd: this.cwd,
      ultrafast: this.ultrafast,
    })
    this.client = client

    // 注册权限审批回调：遵循 DSH 权限联动策略，未配置时回退 autoApprove。
    client.onRequest('item/commandExecution/requestApproval', async (params) => {
      const ok = this.permissionPolicy
        ? shouldApproveCodexCommand(params, this.permissionPolicy)
        : this.autoApprove
      return { decision: ok ? 'accept' : 'decline' }
    })
    client.onRequest('item/fileChange/requestApproval', async () => {
      const ok = this.permissionPolicy
        ? Boolean(this.permissionPolicy.allowFileApproval)
        : this.autoApprove
      return { decision: ok ? 'accept' : 'decline' }
    })
    client.onRequest('item/permissions/requestApproval', async (params) => {
      const ok = this.permissionPolicy
        ? Boolean(!this.permissionPolicy.readOnly && (this.permissionPolicy.allowFileApproval || this.permissionPolicy.allowCommandApproval))
        : this.autoApprove
      return {
        permissions: ok ? (params?.permissions ?? {}) : {},
        scope: 'turn',
      }
    })
    client.onRequest('execCommandApproval', async (params) => {
      const ok = this.permissionPolicy
        ? shouldApproveCodexCommand(params, this.permissionPolicy)
        : this.autoApprove
      return { decision: ok ? 'approved' : 'denied' }
    })
    client.onRequest('applyPatchApproval', async () => {
      const ok = this.permissionPolicy
        ? Boolean(this.permissionPolicy.allowFileApproval)
        : this.autoApprove
      return { decision: ok ? 'approved' : 'denied' }
    })
    client.onRequest('item/tool/requestUserInput', async () => ({ answers: {} }))

    // 订阅流式事件与状态通知。
    client.onNotification('item/agentMessage/delta', (params) => {
      if (params?.threadId && this.threadId && params.threadId !== this.threadId) return
      const text = typeof params?.delta === 'string' ? params.delta : ''
      if (!text) return
      if (typeof params?.itemId === 'string') this.streamedAgentItemIds.add(params.itemId)
      this.emit('message', { content: text, turn: this.turn, step: this.step })
    })

    const onReasoningDelta = (params) => {
      if (params?.threadId && this.threadId && params.threadId !== this.threadId) return
      const text = typeof params?.delta === 'string' ? params.delta : ''
      if (text) this.emit('thought', { text, turn: this.turn, step: this.step })
    }
    client.onNotification('item/reasoning/summaryTextDelta', onReasoningDelta)
    client.onNotification('item/reasoning/textDelta', onReasoningDelta)

    client.onNotification('item/started', (params) => {
      if (params?.threadId && this.threadId && params.threadId !== this.threadId) return
      const item = params?.item
      const toolRecord = normalizeCodexToolItem(item, false)
      if (toolRecord) {
        this.emit('tool', toolRecord)
      }
    })

    client.onNotification('item/completed', (params) => {
      if (params?.threadId && this.threadId && params.threadId !== this.threadId) return
      const item = params?.item
      if (!item || typeof item !== 'object') return
      if (item.type === 'agentMessage') {
        if (typeof item.id === 'string' && !this.streamedAgentItemIds.has(item.id) && typeof item.text === 'string' && item.text.length > 0) {
          this.emit('message', { content: item.text, turn: this.turn, step: this.step })
        }
        return
      }
      const toolRecord = normalizeCodexToolItem(item, true)
      if (toolRecord) {
        this.emit('tool', toolRecord)
      }
    })

    client.onNotification('thread/tokenUsage/updated', (params) => {
      if (params?.threadId && this.threadId && params.threadId !== this.threadId) return
      const last = params?.tokenUsage?.last ?? params?.tokenUsage?.total
      if (!last || typeof last !== 'object') return
      const mapped = {
        inputTokens: last.inputTokens,
        outputTokens: last.outputTokens,
        totalTokens: last.totalTokens,
        cachedReadTokens: last.cachedInputTokens,
        cacheWriteTokens: last.cacheWriteInputTokens,
        thoughtTokens: last.reasoningOutputTokens,
      }
      this.latestUsage = mapped
      this.emit('usage', { usage: mapped })
    })

    client.onNotification('account/rateLimits/updated', (params) => {
      this.latestRateLimits = params
      this.emit('rateLimits', params)
    })

    client.onNotification('turn/completed', (params) => {
      if (params?.threadId && this.threadId && params.threadId !== this.threadId) return
      const turnObj = params?.turn
      const waiter = this.activeTurnWaiter
      if (!waiter) return
      this.activeTurnWaiter = undefined
      this.activeTurnId = undefined
      const status = typeof turnObj?.status === 'string' ? turnObj.status : 'completed'
      if (status === 'failed' && turnObj?.error) {
        const msg = turnObj.error?.message || JSON.stringify(turnObj.error)
        waiter.reject(new Error(`Codex turn failed: ${msg}`))
        return
      }
      const stopReason = status === 'interrupted' ? 'cancelled' : 'end_turn'
      waiter.resolve({ stopReason, status, usage: this.latestUsage })
    })

    client.onNotification('error', (params) => {
      if (params?.willRetry) return
      const msg = params?.error?.message || params?.message || 'Codex app-server error'
      if (this.activeTurnWaiter) {
        const waiter = this.activeTurnWaiter
        this.activeTurnWaiter = undefined
        this.activeTurnId = undefined
        waiter.reject(new Error(msg))
      } else {
        this.emit('error', new Error(msg))
      }
    })

    client.on('error', (error) => {
      if (this.activeTurnWaiter) {
        const waiter = this.activeTurnWaiter
        this.activeTurnWaiter = undefined
        this.activeTurnId = undefined
        waiter.reject(error)
      }
      this.emit('error', error)
    })

    client.on('exit', ({ code, signal }) => {
      if (this.activeTurnWaiter) {
        const waiter = this.activeTurnWaiter
        this.activeTurnWaiter = undefined
        this.activeTurnId = undefined
        waiter.reject(new Error(`codex app-server exited unexpectedly (code=${code}, signal=${signal})`))
      }
    })

    await client.start()

    const approvalPolicy = this.permissionPolicy?.approvalPolicy ?? 'on-request'
    const sandbox = this.permissionPolicy?.sandbox ?? 'workspace-write'
    const serviceTier = this.ultrafast ? 'fast' : undefined

    let threadResult
    this.resumed = false
    if (this.resumeThreadId) {
      try {
        threadResult = await client.request('thread/resume', {
          threadId: this.resumeThreadId,
          cwd: this.cwd,
          approvalPolicy,
          sandbox,
          modelProvider: 'openai',
          excludeTurns: true,
          ...(this.model ? { model: this.model } : {}),
          ...(serviceTier ? { serviceTier } : {}),
        })
        this.resumed = true
      } catch {
        // 远端 rollout 不存在或已过期：自动优雅降级为新建 thread。
        threadResult = undefined
        this.resumed = false
      }
    }

    if (!threadResult) {
      threadResult = await client.request('thread/start', {
        cwd: this.cwd,
        approvalPolicy,
        sandbox,
        ephemeral: this.ephemeral,
        modelProvider: 'openai',
        ...(this.model ? { model: this.model } : {}),
        ...(serviceTier ? { serviceTier } : {}),
      })
    }

    const thread = threadResult?.thread ?? {}
    this.threadId = typeof thread.id === 'string' ? thread.id : threadResult?.threadId
    if (!this.threadId) {
      throw new Error('Codex thread/start did not return a thread id')
    }
    this.sessionId = this.threadId
    if (typeof thread.model === 'string' && thread.model) {
      this.currentModelId = thread.model
    }
    this.lastPlanMode = Boolean(this.permissionPolicy?.planMode)
    this.lastUltrafast = this.ultrafast
    return this.threadId
  }

  /**
   * 切换后续回合使用的 Codex 模型（在 `turn/start` 中动态生效）。
   *
   * @param {string} modelId - 模型 ID（如 `gpt-6.3-astra`）
   * @returns {Promise<void>} 完成
   */
  async setModel(modelId) {
    if (typeof modelId !== 'string' || !modelId.trim()) return
    this.model = modelId.trim()
    this.currentModelId = this.model
  }

  /**
   * 发送一条用户提示（纯文本或 UserInput[]）并等待 `turn/completed`。
   *
   * @param {string | Array<object>} promptOrInput - 提示文本或 Codex UserInput[]
   * @param {AbortSignal} [signal] - 中止信号
   * @param {{permissionPolicy?: object, ultrafast?: boolean}} [turnOptions] - 本轮动态参数
   * @returns {Promise<{stopReason: string, usage?: object}>} 结束结果
   */
  async send(promptOrInput, signal, turnOptions = {}) {
    const client = this.client
    if (!client || !this.threadId) throw new Error('Codex driver is not started')
    if (turnOptions.permissionPolicy !== undefined) {
      this.permissionPolicy = turnOptions.permissionPolicy
    }
    if (typeof turnOptions.ultrafast === 'boolean') {
      this.ultrafast = turnOptions.ultrafast
    }

    this.turn += 1
    this.step = 1
    this.latestUsage = undefined
    this.streamedAgentItemIds.clear()

    const completion = new Promise((resolvePromise, rejectPromise) => {
      this.activeTurnWaiter = { resolve: resolvePromise, reject: rejectPromise }
    })

    const onAbort = () => {
      void this.interrupt()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const input = Array.isArray(promptOrInput)
      ? promptOrInput
      : [{ type: 'text', text: String(promptOrInput ?? '') }]

    const effectiveModel = this.model || this.currentModelId
    const planMode = Boolean(this.permissionPolicy?.planMode)
    const turnParams = {
      threadId: this.threadId,
      input,
      ...(this.model ? { model: this.model } : {}),
    }

    if (this.permissionPolicy) {
      turnParams.approvalPolicy = this.permissionPolicy.approvalPolicy
      if (this.permissionPolicy.sandboxPolicy) {
        turnParams.sandboxPolicy = this.permissionPolicy.sandboxPolicy
      }
      if (effectiveModel && (planMode || this.lastPlanMode)) {
        turnParams.collaborationMode = {
          mode: planMode ? 'plan' : 'default',
          settings: {
            model: effectiveModel,
            developer_instructions: null,
          },
        }
      }
    }

    if (this.ultrafast) {
      turnParams.serviceTier = 'fast'
    } else if (this.lastUltrafast) {
      turnParams.serviceTier = 'default'
    }

    try {
      const startResult = await client.request('turn/start', turnParams, signal)
      this.lastPlanMode = planMode
      this.lastUltrafast = this.ultrafast
      this.activeTurnId = startResult?.turn?.id
      const result = await completion
      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'end_turn'
      this.emit('done', { stopReason, usage: result?.usage, turn: this.turn, step: this.step })
      return result
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.activeTurnWaiter = undefined
      this.activeTurnId = undefined
    }
  }

  /**
   * 中断当前运行中的回合。
   *
   * @returns {Promise<void>} 完成
   */
  async interrupt() {
    if (!this.client || !this.threadId || !this.activeTurnId) return
    try {
      await this.client.request('turn/interrupt', {
        threadId: this.threadId,
        turnId: this.activeTurnId,
      })
    } catch {
      // 中断失败不阻断。
    }
  }

  /**
   * 通过当前活跃连接读取实时额度（不额外拉起进程）。
   *
   * @returns {Promise<any>} 原始额度载荷
   */
  async readRateLimits() {
    if (!this.client || this.client.closed) throw new Error('Codex driver is not running')
    const previous = this.latestRateLimits
    const result = await this.client.request('account/rateLimits/read', {}, AbortSignal.timeout(20_000))
    if (this.latestRateLimits === previous) this.latestRateLimits = result
    return result
  }

  /**
   * 通过当前活跃连接拉取可用模型列表。
   *
   * @returns {Promise<Array<{id: string, label: string}>>} 模型列表
   */
  async listModels() {
    if (!this.client || this.client.closed) throw new Error('Codex driver is not running')
    const result = await this.client.request('model/list', {})
    const models = parseCodexModels(result)
    this.models = models
    return models
  }

  /**
   * 关闭会话并彻底释放 `codex app-server` 子进程。
   *
   * @returns {Promise<void>} 完成
   */
  async close() {
    if (this.activeTurnWaiter) {
      const waiter = this.activeTurnWaiter
      this.activeTurnWaiter = undefined
      waiter.reject(new Error('Codex driver closed'))
    }
    this.activeTurnId = undefined
    if (this.client) {
      await this.client.close()
      this.client = undefined
    }
    this.threadId = undefined
    this.sessionId = undefined
  }
}

/**
 * 启动一次短生命周期 `codex app-server`，执行回调后立即销毁子进程（避免空挂）。
 *
 * @template T
 * @param {object} options - 选项
 * @param {string} [options.command] - `codex` 可执行路径
 * @param {number} [options.timeoutMs] - 超时毫秒数
 * @param {(client: CodexRpcClient, signal: AbortSignal) => Promise<T>} fn - 查询函数
 * @returns {Promise<T>} 查询结果
 */
async function withEphemeralCodexClient(options, fn) {
  const timeoutMs = options?.timeoutMs ?? 20_000
  const client = new CodexRpcClient({
    command: options?.command,
    cwd: options?.cwd || process.cwd(),
  })
  client.on('error', (error) => client.failAll(error))
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    await client.start(signal)
    return await fn(client, signal)
  } finally {
    await client.close().catch(() => {})
  }
}

/**
 * 按需短查询本机 Codex 可用模型清单（查询完毕立即关闭子进程）。
 *
 * @param {{command?: string, timeoutMs?: number}} [options] - 选项
 * @returns {Promise<Array<{id: string, label: string}>>} 模型清单
 */
export async function fetchCodexModels(options = {}) {
  return withEphemeralCodexClient(options, async (client, signal) => {
    const result = await client.request('model/list', {}, signal)
    const models = parseCodexModels(result)
    if (models.length === 0) throw new Error('codex model/list returned no models')
    return models
  })
}

/**
 * 按需短查询本机 Codex 实时额度（查询完毕立即关闭子进程）。
 *
 * @param {{command?: string, timeoutMs?: number, threshold?: number}} [options] - 选项
 * @returns {Promise<object>} 归一化后的 Codex 额度分组
 */
export async function fetchCodexRateLimits(options = {}) {
  return withEphemeralCodexClient(options, async (client, signal) => {
    const result = await client.request('account/rateLimits/read', {}, signal)
    return parseCodexRateLimits(result, {
      threshold: options.threshold,
      fetchedAt: Date.now(),
    })
  })
}
