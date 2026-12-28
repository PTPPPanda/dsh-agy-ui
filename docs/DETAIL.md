# dsh-agy-ui

以**模型感知条件路由层**的方式把本机正版 `agy acp --stdio` 接入 DeepSeek Harness：保留 DSH 原生 `agent-loop` 启用状态，仅在当前会话模型属于 Gemini / AGY 系列时由 `agy acp` 单循环接管；DeepSeek、MiniMax 等其他模型继续走 DSH 原生 `agent-loop`。

## 它做什么

- **保留原生 `agent-loop`**：`cordis.patch.yml` 不设置 `agent-loop: disabled: true`，不破坏现有 profile 与内置循环。
- **按模型实时路由（免重启）**：
  - 当当前会话模型命中 `agy models` 列表，或 `provider` / `model` 标识包含 `gemini` / `antigravity` / `agy` 时，将本轮执行路由到本机 `agy acp --stdio`，由 AGY 单循环完成规划与工具执行（避免双循环冲突）。
  - 其他模型（DeepSeek、MiniMax 等）直接透传给 DSH 原生 `agent-loop`，不拦截、不改写请求，也不拉起 AGY 进程。
  - 同一会话内切回非 Gemini 模型时，立即关闭并清理该会话的 `agy acp` 子进程，无残留占用。
- **完整 ACP 协议对接**：流式回复、思考轨迹（thinking）、工具调用卡片、模型列表（`agy models`）全部走官方 stdio JSON-RPC 协议。
- **实时额度胶囊**：后台定时及每轮对话结束后调用官方 `agy usage --json`（60 秒缓存），在 DSH Web UI 顶栏工具区渲染紧凑额度胶囊，点击展开各模型剩余额度详情弹窗；剩余额度低于 20% 时高亮黄色预警。

## 凭证边界（重要）

本插件**不读取、不复制任何 Antigravity 凭证文件**。

- 不访问 `~/.gemini/antigravity*`、`%APPDATA%\Antigravity` 或任何令牌存储。
- 鉴权、模型访问、工具执行与额度查询**全部发生在 `agy` 子进程内部**。Harness 只看到 ACP 的 JSON-RPC 消息流。
- 工具权限请求默认自动批准（`autoApprove: true`），批准动作由本机 `agy` 进程执行。

## 配置

配置写在插件的 `cordis.patch.yml` 里，或用 Plugin Manager 编辑该插件行的 config。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `agyPath` | `%LOCALAPPDATA%\agy\bin\agy.exe` | `agy` 可执行文件的绝对路径（该文件通常不在 PATH 上） |
| `routingEnabled` | `true` | 是否启用 Gemini / AGY 模型的条件路由接管；设为 `false` 时所有模型走原生 `agent-loop` |
| `model` | 空 | 默认模型 ID；留空则使用当前会话模型或 `agy` 自己的默认模型 |
| `autoApprove` | `true` | 是否自动批准 agy 的权限请求 |
| `logFile` | 空 | agy ACP 的日志文件路径 |
| `modelsCacheMs` | `300000` | 模型清单缓存时长（毫秒），`0` 表示每次重新读取 |
| `usageCacheMs` | `60000` | 实时额度缓存时长（毫秒），默认 60 秒 |
| `usagePollMs` | `60000` | 后台定时刷新额度的间隔（毫秒），`0` 表示关闭后台定时 |
| `lowQuotaThreshold` | `0.2` | 低额度黄色预警阈值（`0~1`），默认 `0.2`（20%） |

## 一键切回原版与恢复

插件目录下 `scripts\` 提供三个脚本：

| 脚本 | 作用 |
| --- | --- |
| `restore-original-deepseek.ps1` | 一键切回原版：保持原生 `agent-loop` 启用，停用 `dsh-agy-ui` 条件接管（`disabled: true` + `routingEnabled: false`），强制所有模型（含 Gemini）走原生 `agent-loop`；不删除插件 |
| `enable-agy-runtime.ps1` | 重新启用条件路由：保持原生 `agent-loop` 启用，移除 `disabled: true` 并置 `routingEnabled: true` |
| `toggle-agy-runtime.cmd` | 双击即可在两种状态间一键切换（也可带 `restore` / `enable` 参数） |

脚本只修改**本插件自己的** `cordis.patch.yml`，不直接改写 profile 的任何文件；每次修改前会自动备份，改完后重启 DSH（或重载 profile）生效。
