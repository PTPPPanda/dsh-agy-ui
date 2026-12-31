# dsh-agy-ui

为 **DeepSeek Harness (DSH)** 提供**双外部官方 CLI 条件路由**与**统一实时额度控制中心**：

- **Gemini / Antigravity (`agy`)**：通过本机官方 `agy acp --stdio` 协议接入 Gemini / Claude 模型组、流式输出、思考轨迹、工具调用卡片与实时额度（`agy usage --json`）。
- **ChatGPT Plus (`codex`)**：通过本机官方 `@openai/codex` `codex app-server` 接入 Codex 模型组、实时额度（`account/rateLimits/read`）与一键代码审查（`codex review`）。
- **保留原生 `agent-loop`**：绝不禁用 DSH 内置 `agent-loop`。DeepSeek、MiniMax 等其他模型继续直接走原生循环，零拦截、零改写、零额外子进程。

---

## 核心特性

- **按引擎独立启停（免重启、零残留）**：
  - 在顶栏额度胶囊打开 **AGY / Codex 控制中心**，可随时单独开启或关闭：
    - **启用 Gemini / Antigravity (agy)**（`agyEnabled`）
    - **启用 ChatGPT Plus (Codex)**（`codexEnabled`）
    - **条件路由总开关**（`routingEnabled`）
  - **首次自动探测**：`settings.json` 尚无对应字段时，自动探测本机是否安装了 `agy` / `codex` CLI——装了哪个默认开启哪个，未装的默认关闭。
  - **即时生效**：关闭任意引擎会立即注销其 DSH LLM 适配器（右下角模型下拉框实时消失）、关闭该引擎的所有活跃子进程、停止对应额度轮询，并自动隐藏相关额度卡片与专属按钮（如 Codex 极速模式 / 一键代码审查）。
  - 两个引擎全部关闭（或总开关关闭）时，顶栏胶囊显示简洁中性状态（`外部引擎已关闭`），点击仍可随时重新开启。
- **跨平台自动探测路径**：
  - `agyPath` 与 `codexPath` 默认留空，按 Windows / macOS / Linux 常见安装路径 + `PATH` 自动探测，也支持在配置中手动覆盖绝对路径。
- **零第三方依赖**：纯 Node.js（`>=22`）原生模块实现，不额外安装 npm 包。

---

## 合规与凭证边界

本插件严格遵循**纯官方 CLI 驱动、零凭证读取、零网页逆向**原则：

- **不读取、不复制、不解析** `~/.gemini/antigravity*`、`~/.codex/auth.json`、`%APPDATA%\Antigravity` 或任何令牌存储文件。
- 所有鉴权、模型访问、工具执行与额度查询**全部发生在各自官方 CLI 子进程内部**，本插件仅通过官方 stdio JSON-RPC / CLI 输出与其通信。

---

## 前置要求

插件兼容 **DeepSeek Harness `>=0.3.0-rc.5 <0.5.0-0`**（已验证 `0.4.0-rc.1`）。

按你的订阅情况**任选其一或两者皆装**即可：

### 1. 仅使用 Gemini / Antigravity (`agy`)
- 安装 Antigravity CLI（`agy`）
- 终端运行并完成官方登录：
  ```bash
  agy login
  ```

### 2. 仅使用 ChatGPT Plus (`codex`)
- 全局安装官方 Codex CLI：
  ```bash
  npm i -g @openai/codex
  ```
- 终端运行并完成官方 ChatGPT 登录：
  ```bash
  codex login
  ```

### 3. 两个都没装
插件同样可以正常启动，不会抛错也不会影响 DSH 原生 `agent-loop`。打开控制中心弹窗即可看到简洁的安装与登录引导；安装完成后重新打开对应开关即可立即生效。

---

## 安装方式

### 方式一：通过 DSH 插件市场 / CLI 安装（推荐）
```bash
dsh plugin add <本仓库路径或包名>
```

### 方式二：本地开发 / Junction 链接安装
1. 将本仓库放到 DSH 插件目录（例如 `~/.dsh/plugins/dsh-agy-ui`）。
2. 使用 DSH 官方命令添加到你的 profile（如 `desktop`），确保 `package.json` 与 `pnpm-lock.yaml` 同步登记。
3. 重启 DeepSeek Harness 即可在会话顶栏右侧看到实时额度胶囊。

---

## 单订阅用户如何按需开关

1. 点击会话顶栏右侧的实时额度胶囊（如 `Gemini 80% · Codex 100%` 或 `外部引擎已关闭`）。
2. 在弹窗「功能开关与快捷操作」最顶部切换：
   - **只有 Gemini 订阅**：开启 `启用 Gemini / Antigravity (agy)`，关闭 `启用 ChatGPT Plus (Codex)`。
   - **只有 ChatGPT Plus 订阅**：关闭 `启用 Gemini / Antigravity (agy)`，开启 `启用 ChatGPT Plus (Codex)`。
   - **暂时全走原生模型**：关闭 `条件路由总开关` 或同时关闭两个引擎开关。
3. 开关状态会自动持久化至 `~/.dsh/plugin-data/dsh-agy-ui/settings.json`，**无需重启 DSH** 即可生效。

---

## 配置项（可选）

写在 `cordis.patch.yml` 的 `dsh-agy-ui` 节点下（或在 Plugin Manager 中编辑）：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `agyPath` | `''`（自动探测） | `agy` 可执行路径；留空时按 OS 常见路径与 `PATH` 自动探测 |
| `codexPath` | `''`（自动探测） | `codex` 可执行路径；留空时自动解析全局 `@openai/codex` 或 `PATH` |
| `agyEnabled` | 自动探测 | 可选初始默认值；仅在 `settings.json` 尚未保存该键时生效 |
| `codexEnabled` | 自动探测 | 可选初始默认值；仅在 `settings.json` 尚未保存该键时生效 |
| `routingEnabled` | `true` | 条件路由总开关；设为 `false` 时所有模型走原生 `agent-loop` |
| `autoApprove` | `true` | 是否自动批准 CLI 权限请求 |
| `modelsCacheMs` | `300000` | 模型清单缓存时间（毫秒） |
| `usageCacheMs` | `60000` | 实时额度缓存时间（毫秒） |
| `usagePollMs` | `60000` | 后台定时刷新额度间隔（毫秒），`0` 表示关闭定时轮询 |
| `lowQuotaThreshold` | `0.2` | 低额度黄色预警阈值（`0~1`） |

---

## 一键回滚 / 切回原版 DeepSeek

插件自带 `scripts/` 脚本（仅修改本插件自己的 `cordis.patch.yml`，不会删除插件或修改 DSH 核心文件，每次改动前自动备份）：

- **切回原版 DeepSeek**（停用条件接管，强制所有模型走原生 `agent-loop`）：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\restore-original-deepseek.ps1
  ```
- **重新启用条件路由**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\enable-agy-runtime.ps1
  ```
- **双击切换**：运行 `scripts\toggle-agy-runtime.cmd`。

---

## 常见问题

**Q：打开某个开关后提示「未检测到 agy CLI / codex CLI」怎么办？**  
确认对应 CLI 已安装并能直接在终端运行；若安装在非标准路径，请在插件配置中填写 `agyPath` 或 `codexPath` 的绝对路径。

**Q：切换开关后需要重启 DSH 吗？**  
不需要。宿主会即时调用适配器 `dispose()` / `registerAdapter()` 并触发 `llm/adapters-updated`，模型下拉框与顶栏胶囊会实时刷新。

**Q：报错 `workspace routing discovery failed` 是插件问题吗？**  
这是底层 `codex.exe` 在连接 `chatgpt.com` 时网络/代理瞬断导致（日志中可见 `is_connect=true`）。网络恢复后重试，或在控制中心点击「重置当前会话」/ 新开会话即可。

**Q：本插件会影响我现有的 DeepSeek / MiniMax 会话吗？**  
不会。`agent-loop` 始终保持启用，只有当前会话选中 `agy` 或 `codex` 模型组时才会路由到对应外部 CLI。

---

## 顺手安利：Muse 个人 AI 智能体

作者日常在用 Muse（Meta 的个人 AI 智能体，能操作电脑、浏览器，帮你干活）。想试试的话，加入后 48 小时内在「设置」里兑现邀请码，我们各得 10 亿 Muse 词元：

- 邀请码：**M6O7GA**
- 加入：https://muse.ai/join
