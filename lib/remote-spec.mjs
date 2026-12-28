/**
 * agy RPC 通道契约：Host 与 Client 共用的通道名与处理器工厂。
 *
 * 使用 DSH 官方标准 `connection.rpc.handle` / `connection.rpc.call` 通道，
 * 不依赖编译期装饰器或私有构建产物，确保纯 JS 插件在 Host 与 Web Client 两侧稳定通信。
 */

/** Host ↔ Client 的 RPC 通道名（必须保留前导 `/`）。 */
export const RPC_CHANNEL = '/dsh-agy-ui'

/** Host 侧 Service 的 Cordis 键。 */
export const SERVICE_KEY = 'agyModels'

/**
 * 构造 Host 侧 `connection.rpc.handle` 回调。
 *
 * 端点列表：
 *   - `models`：列出可用模型清单
 *   - `status`：读取运行时状态、子进程计数与功能开关快照
 *   - `select`：切换默认模型（`{ model: string }`）
 *   - `usage`：读取实时额度快照（走 60 秒缓存）
 *   - `refresh-usage`：手动刷新，合并并发和 5 秒内的重复查询
 *   - 以上两个额度端点可传入 includeStatus，随快照返回轻量状态
 *   - `settings`：读取持久化运行时开关
 *   - `settings-update`：更新并持久化运行时开关（关闭总开关时立即释放所有外部子进程）
 *   - `reset-binding`：清除指定会话的外部会话绑定并释放其子进程
 *   - `codex-review`：调用官方 `codex review` 对当前工作区未提交改动执行非交互式代码审查
 *
 * @param {object} runtime - AgyRuntime 实例
 * @returns {(endpoint: string, payload: unknown) => Promise<{ok: true, value: unknown} | {ok: false, error: {code: string, message: string}}>} RPC 处理器
 */
export function createRpcHandler(runtime) {
  return async (endpoint, payload) => {
    const clean = String(endpoint ?? '').replace(/^\/+/, '')
    try {
      switch (clean) {
        case 'models':
          return { ok: true, value: await runtime.models() }
        case 'status':
          return { ok: true, value: runtime.remoteStatus() }
        case 'select':
          return { ok: true, value: runtime.remoteSelect(payload) }
        case 'usage':
        case 'refresh-usage':
        case 'refreshUsage': {
          const snapshot = clean === 'usage' ? await runtime.remoteUsage() : await runtime.remoteRefreshUsage()
          const value = payload?.includeStatus
            ? { ...snapshot, status: runtime.remoteSettings() }
            : snapshot
          return { ok: true, value }
        }
        case 'settings':
          return { ok: true, value: runtime.remoteSettings() }
        case 'settings-update':
        case 'updateSettings':
          return { ok: true, value: await runtime.remoteUpdateSettings(payload) }
        case 'reset-binding':
        case 'resetBinding':
          return { ok: true, value: await runtime.remoteResetBinding(payload) }
        case 'codex-review':
        case 'codexReview':
          return { ok: true, value: await runtime.remoteCodexReview(payload) }
        default:
          return {
            ok: false,
            error: {
              code: 'not-found',
              message: `unknown dsh-agy-ui rpc endpoint: ${clean}`,
            },
          }
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'internal',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
}
