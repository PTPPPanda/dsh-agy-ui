# 更新日志（Changelog）

## v1.0.3 (2026-12-29)

### 修复与改进

- **修复重启 DSH 后历史记录加载失败的问题**（`e697b56`）：
  - 新会话首轮写入 `system/message` 头时，将 `source.kind` 由 `'system'` 修正为 DSH v4 宿主冷加载校验要求的 `'system-prompt'`，彻底解决通过 AGY / Codex 新建的会话在重启 DSH 后提示 `stored session ... failed validation: message must have system-prompt source` 导致无法查看历史记录的问题。
- **包含自 v1.0.1 以来的改进**（`83171cd`）：
  - 回合结束后自动识别回复中的本地文件引用并追加 DSH 原生 `deliverables/presented` 交付卡片事件；
  - 对齐 `tool/result` 持久化格式为 DSH 原生 `role: 'tool'` 结构，避免日志校验中断。
- **自动化发布**：新增 GitHub Actions 自动 Release 工作流，推送 `v*` Tag 时自动读取本文件对应版本说明并创建 GitHub Release。

**Full Changelog**: https://github.com/PTPPPanda/dsh-agy-ui/compare/v1.0.1...v1.0.3

## v1.0.1 (2026-12-28)

- 对齐 `tool/result` 结构与 DSH 原生规范并规范化 `toolCallId`。

## v1.0.0 (2026-12-27)

- 首次公开发布：支持 Gemini / Antigravity (`agy`) 与 ChatGPT Plus (`codex`) 双引擎官方 CLI 条件路由与实时额度控制中心，保留原生 `agent-loop`。
