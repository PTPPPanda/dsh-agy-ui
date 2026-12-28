window.__ModuleLoader__.load({
  id: 'dsh-agy-ui',
  factory(require) {
    const React = require('react')
    let ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch {
      // 无 react-dom 时回退到行内相对定位渲染弹窗。
    }
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React
    const ID = 'dsh-agy-ui'
    const RPC_CHANNEL = '/dsh-agy-ui'
    const STYLE_ID = 'dsh-agy-ui-style'
    const DEFAULT_LOW_THRESHOLD = 0.2
    const CLIENT_SYNC_INTERVAL_MS = 60_000

    const DEFAULT_SETTINGS = {
      routingEnabled: true,
      agyEnabled: true,
      codexEnabled: true,
      imagePassthrough: true,
      resumeBindings: true,
      shareMnemonMemory: true,
      followDshPermissions: true,
      codexUltrafast: false,
    }

    // 客户端文案：随宿主语言切换。
    const ZH = {
      'agy 实时额度': 'AGY / Codex 控制中心',
      '实时额度': '实时额度',
      '功能开关与快捷操作': '功能开关与快捷操作',
      '路由已启用': '路由启用',
      '路由已停用': '路由停用',
      '子进程': '子进程',
      '刷新额度': '刷新额度',
      '刷新中…': '刷新中…',
      '加载中…': '加载中…',
      '读取失败': '读取失败',
      '低额度预警': '低额度预警',
      '低于 {p}%': '低于 {p}%',
      '每周额度': '每周额度',
      '5 小时额度': '5 小时额度',
      '暂无额度数据': '暂无额度数据',
      '更新于刚刚': '更新于刚刚',
      '更新于 {s} 秒前': '更新于 {s} 秒前',
      '更新于 {m} 分钟前': '更新于 {m} 分钟前',
      '已过期缓存': '部分或最近刷新失败，正显示可用缓存',
      '60 秒缓存 · 每轮对话后自动更新': '60 秒缓存 · 同步刷新 Antigravity 与 Codex 额度',
      '点击打开控制中心与额度详情': '点击打开 AGY / Codex 控制中心与实时额度',
      '即将重置': '即将重置',
      '{time} 重置': '{time} 重置',
      '条件路由总开关': '条件路由总开关',
      '关闭后全部走原生 agent-loop 并立即释放子进程': '关闭后全走原生 agent-loop 并立即释放子进程',
      '启用 Gemini / Antigravity (agy)': '启用 Gemini / Antigravity (agy)',
      '注册 Antigravity 模型组、ACP 路由与实时额度': '注册 Antigravity 模型组、ACP 路由与实时额度',
      '启用 ChatGPT Plus (Codex)': '启用 ChatGPT Plus (Codex)',
      '注册 Codex 模型组、路由、额度与代码审查': '注册 Codex 模型组、路由、额度与代码审查',
      '外部引擎已关闭': '外部引擎已关闭',
      '未检测到 agy CLI': '未检测到 agy CLI',
      '请先安装 Antigravity CLI 并运行 agy login（或在插件设置中配置 agyPath）': '请先安装 Antigravity CLI 并运行 agy login（或在插件设置中配置 agyPath）',
      '未检测到 codex CLI': '未检测到 codex CLI',
      '请运行 npm i -g @openai/codex && codex login（或在插件设置中配置 codexPath）': '请运行 npm i -g @openai/codex && codex login（或在插件设置中配置 codexPath）',
      '未检测到任何外部 CLI': '未检测到外部 CLI',
      '已关闭 AGY 并释放 {n} 个子进程': '已关闭 AGY 并释放 {n} 个子进程',
      '已关闭 Codex 并释放 {n} 个子进程': '已关闭 Codex 并释放 {n} 个子进程',
      '图片/截图透传': '图片/截图透传',
      '将消息中的截图/图片透传给 AGY 与 Codex': '粘贴的截图与图片附件透传给 AGY / Codex',
      '重启续聊记忆': '重启续聊记忆',
      '持久化外部会话 ID，重启后优先续接上下文': '持久化外部会话 ID，重启后优先续接上下文',
      '重置当前会话': '重置当前会话',
      '重置中…': '重置中…',
      '已清除当前会话外部绑定，下轮开启新上下文': '已清除当前会话外部绑定，下轮将开启干净上下文',
      '当前会话暂无外部绑定': '当前会话暂无外部绑定',
      '共享 Mnemon 记忆': '共享 Mnemon 记忆',
      '首轮注入工作区 Mnemon 长期记忆与项目档案': '首轮自动注入 Mnemon 长期记忆与项目档案',
      '跟随 DSH 权限模式': '跟随 DSH 权限模式',
      '同步只读 / 写工作区 / 全权与计划模式': '同步只读 / 写工作区 / 全权及计划模式',
      'Codex 极速模式': 'Codex 极速模式',
      '启用 ultrafast_mode 优先加速通道': '启用 ultrafast_mode 优先加速通道',
      '一键 Codex 代码审查': '一键 Codex 代码审查',
      '代码审查中…': '代码审查中…',
      '审查报告': 'Codex 审查报告',
      '展开报告': '展开',
      '收起报告': '收起',
      '复制报告': '复制报告',
      '已复制': '已复制',
      '已释放 {n} 个外部子进程': '已停用条件路由并释放 {n} 个外部子进程',
      '保存失败': '保存失败',
      '操作失败': '操作失败',
    }

    const EN = {
      'agy 实时额度': 'AGY / Codex Control Center',
      '实时额度': 'Live Quota',
      '功能开关与快捷操作': 'Feature Switches & Quick Actions',
      '路由已启用': 'Routing On',
      '路由已停用': 'Routing Off',
      '子进程': 'Processes',
      '刷新额度': 'Refresh',
      '刷新中…': 'Refreshing…',
      '加载中…': 'Loading…',
      '读取失败': 'Could not load',
      '低额度预警': 'Low quota',
      '低于 {p}%': 'Below {p}%',
      '每周额度': 'Weekly limit',
      '5 小时额度': '5-hour limit',
      '暂无额度数据': 'No quota data yet',
      '更新于刚刚': 'Updated just now',
      '更新于 {s} 秒前': 'Updated {s}s ago',
      '更新于 {m} 分钟前': 'Updated {m}m ago',
      '已过期缓存': 'Partial or recent refresh failed; showing available cache',
      '60 秒缓存 · 每轮对话后自动更新': '60s cache · refreshes Antigravity & Codex quota together',
      '点击打开控制中心与额度详情': 'Click to open AGY / Codex Control Center & live quota',
      '即将重置': 'Resets soon',
      '{time} 重置': 'Resets {time}',
      '条件路由总开关': 'Conditional Routing',
      '关闭后全部走原生 agent-loop 并立即释放子进程': 'Off forces native agent-loop and releases all external processes',
      '启用 Gemini / Antigravity (agy)': 'Enable Gemini / Antigravity (agy)',
      '注册 Antigravity 模型组、ACP 路由与实时额度': 'Register Antigravity models, ACP routing & live quota',
      '启用 ChatGPT Plus (Codex)': 'Enable ChatGPT Plus (Codex)',
      '注册 Codex 模型组、路由、额度与代码审查': 'Register Codex models, routing, quota & code review',
      '外部引擎已关闭': 'External off',
      '未检测到 agy CLI': 'agy CLI not found',
      '请先安装 Antigravity CLI 并运行 agy login（或在插件设置中配置 agyPath）': 'Install Antigravity CLI and run `agy login` (or set agyPath in plugin config).',
      '未检测到 codex CLI': 'codex CLI not found',
      '请运行 npm i -g @openai/codex && codex login（或在插件设置中配置 codexPath）': 'Run `npm i -g @openai/codex && codex login` (or set codexPath in plugin config).',
      '未检测到任何外部 CLI': 'No CLI detected',
      '已关闭 AGY 并释放 {n} 个子进程': 'Disabled AGY and released {n} process(es)',
      '已关闭 Codex 并释放 {n} 个子进程': 'Disabled Codex and released {n} process(es)',
      '图片/截图透传': 'Image Passthrough',
      '将消息中的截图/图片透传给 AGY 与 Codex': 'Forward pasted screenshots/images to AGY & Codex',
      '重启续聊记忆': 'Persist Session Binding',
      '持久化外部会话 ID，重启后优先续接上下文': 'Resume external AGY/Codex context after DSH restarts',
      '重置当前会话': 'Reset session',
      '重置中…': 'Resetting…',
      '已清除当前会话外部绑定，下轮开启新上下文': 'Cleared external binding; next turn starts fresh',
      '当前会话暂无外部绑定': 'No external binding for current session',
      '共享 Mnemon 记忆': 'Share Mnemon Memory',
      '首轮注入工作区 Mnemon 长期记忆与项目档案': 'Inject workspace Mnemon memory on first external turn',
      '跟随 DSH 权限模式': 'Follow DSH Permissions',
      '同步只读 / 写工作区 / 全权与计划模式': 'Sync read-only / workspace-write / full-access & plan mode',
      'Codex 极速模式': 'Codex Ultrafast Mode',
      '启用 ultrafast_mode 优先加速通道': 'Enable ultrafast_mode priority tier for Codex',
      '一键 Codex 代码审查': 'Run Codex Review',
      '代码审查中…': 'Reviewing…',
      '审查报告': 'Codex Review Report',
      '展开报告': 'Expand',
      '收起报告': 'Collapse',
      '复制报告': 'Copy report',
      '已复制': 'Copied',
      '已释放 {n} 个外部子进程': 'Routing paused; released {n} external process(es)',
      '保存失败': 'Failed to save',
      '操作失败': 'Action failed',
    }

    // 样式严格复用 DSH 宿主 `--dsw-alias-*` 主题令牌，适配亮色/暗色主题。
    const CSS = `
.dsh-agy-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary, var(--dsw-alias-text-primary, inherit));
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  border-radius: 6px;
  padding: 4px 9px;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.dsh-agy-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2)));
  border-color: var(--dsw-alias-border-l2, var(--dsw-alias-border-l1));
}
.dsh-agy-button:disabled {
  opacity: 0.55;
  cursor: default;
}
.dsh-agy-button-mini {
  padding: 2px 7px;
  font-size: 10.5px;
  border-radius: 5px;
}
.dsh-agy-button-primary {
  width: 100%;
  padding: 7px 12px;
  font-size: 12px;
  font-weight: 600;
  border-color: var(--dsw-alias-border-l2, var(--dsw-alias-border-l1));
}

/* 顶栏紧凑额度胶囊 */
.dsh-agy-usage-anchor {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: none;
}
.dsh-agy-usage-pill {
  --agy-warn-text: var(--dsw-alias-state-warning-primary, #d97706);
  --agy-warn-bg: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 15%, transparent);
  --agy-warn-border: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 62%, transparent);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-text-primary, inherit));
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
}
.dsh-agy-usage-pill:hover,
.dsh-agy-usage-pill.is-open {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary, var(--dsw-alias-text-primary, inherit));
  border-color: var(--dsw-alias-border-l2, var(--dsw-alias-border-l1));
}
.dsh-agy-usage-pill.is-low {
  background: var(--agy-warn-bg);
  border-color: var(--agy-warn-border);
  color: var(--agy-warn-text);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 20%, transparent);
}
.dsh-agy-usage-pill.is-low:hover,
.dsh-agy-usage-pill.is-low.is-open {
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 24%, transparent);
  border-color: var(--dsw-alias-state-warning-primary, #f59e0b);
}
.dsh-agy-usage-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-state-success-primary, #22c55e);
}
.dsh-agy-usage-pill.is-loading .dsh-agy-usage-dot,
.dsh-agy-usage-pill.is-paused .dsh-agy-usage-dot {
  background: var(--dsw-alias-label-tertiary, #9ca3af);
}
.dsh-agy-usage-pill.is-error .dsh-agy-usage-dot {
  background: var(--dsw-alias-state-error-primary, #ef4444);
}
.dsh-agy-usage-pill.is-low .dsh-agy-usage-dot {
  background: var(--dsw-alias-state-warning-primary, #f59e0b);
  box-shadow: 0 0 6px color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 80%, transparent);
}
.dsh-agy-usage-segs {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.dsh-agy-usage-sep {
  opacity: 0.4;
}
.dsh-agy-usage-seg-low {
  color: var(--dsw-alias-state-warning-primary, #d97706);
  font-weight: 700;
}

/* 控制中心弹窗（三分区 + 内部滚动） */
.dsh-agy-popover {
  width: 376px;
  max-width: calc(100vw - 24px);
  max-height: min(78vh, 660px);
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-primary, var(--dsw-alias-text-primary));
  box-shadow: var(--dsw-alias-shadow-l2, 0 12px 32px rgba(0, 0, 0, 0.24));
  font-size: 12px;
  line-height: 1.45;
  z-index: 9999;
  box-sizing: border-box;
  overflow: hidden;
}

/* 分区 1：顶栏摘要区（固定头部） */
.dsh-agy-summary-bar {
  flex: none;
  padding: 11px 12px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.dsh-agy-summary-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh-agy-summary-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, var(--dsw-alias-text-primary));
}
.dsh-agy-summary-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.dsh-agy-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  height: 20px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-text-secondary, inherit));
  white-space: nowrap;
}
.dsh-agy-badge.is-on {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 50%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 13%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-success-primary, #16a34a);
}
.dsh-agy-badge.is-off {
  border-color: var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}
.dsh-agy-badge-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
.dsh-agy-usage-warn-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 16%, transparent);
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 55%, transparent);
  color: var(--dsw-alias-state-warning-primary, #d97706);
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}

/* 弹窗主体可滚动区域 */
.dsh-agy-popover-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 10px 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.dsh-agy-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh-agy-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh-agy-section-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-text-secondary));
  text-transform: uppercase;
}
.dsh-agy-section-sub {
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}
.dsh-agy-divider {
  height: 1px;
  background: var(--dsw-alias-border-l1);
  margin: 0;
}

/* 分区 2：实时额度区 */
.dsh-agy-usage-groups {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh-agy-usage-group {
  padding: 9px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.dsh-agy-usage-group.is-codex {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 36%, var(--dsw-alias-border-l1));
}
.dsh-agy-usage-group.is-low {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 58%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 9%, var(--dsw-alias-bg-layer-2));
}
.dsh-agy-usage-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh-agy-usage-group-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dsh-agy-usage-source-tag {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  height: 16px;
  border-radius: 4px;
  font-size: 10px;
  font-weight: 600;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary, inherit);
  white-space: nowrap;
}
.dsh-agy-usage-source-tag.is-codex {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 14%, var(--dsw-alias-bg-layer-1));
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 40%, var(--dsw-alias-border-l1));
  color: var(--dsw-alias-state-success-primary, #10b981);
}
.dsh-agy-usage-group-name {
  font-weight: 600;
  font-size: 12px;
}
.dsh-agy-usage-group-desc {
  margin-top: 2px;
  margin-bottom: 7px;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  line-height: 1.35;
}
.dsh-agy-usage-buckets {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.dsh-agy-usage-bucket-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 3px;
}
.dsh-agy-usage-bucket-name {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dsh-agy-usage-bucket-val {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  font-size: 12px;
}
.dsh-agy-usage-bucket-val.is-low {
  color: var(--dsw-alias-state-warning-primary, #d97706);
}
.dsh-agy-usage-bar {
  height: 5px;
  border-radius: 999px;
  background: var(--dsw-alias-border-l1);
  overflow: hidden;
}
.dsh-agy-usage-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-state-success-primary, #22c55e);
  transition: width 220ms ease;
}
.dsh-agy-usage-bar-fill.is-low {
  background: var(--dsw-alias-state-warning-primary, #f59e0b);
}
.dsh-agy-usage-bucket-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 3px;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}
.dsh-agy-usage-stale {
  padding: 6px 8px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 14%, var(--dsw-alias-bg-layer-2));
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warning-primary, #f59e0b) 45%, transparent);
  color: var(--dsw-alias-state-warning-primary, #d97706);
  font-size: 11px;
  word-break: break-word;
}
.dsh-agy-hint {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-text-secondary));
  line-height: 1.4;
}

/* 分区 3：功能开关与快捷操作区 */
.dsh-agy-switches {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dsh-agy-switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.dsh-agy-switch-info {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dsh-agy-switch-title-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dsh-agy-switch-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, var(--dsw-alias-text-primary));
}
.dsh-agy-switch-desc {
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  line-height: 1.35;
}
.dsh-agy-switch-controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

/* 切换开关控件 */
.dsh-agy-toggle {
  position: relative;
  width: 34px;
  height: 19px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1));
  background: var(--dsw-alias-bg-layer-1);
  padding: 0;
  cursor: pointer;
  flex: none;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.dsh-agy-toggle[aria-checked="true"] {
  background: var(--dsw-alias-state-success-primary, #22c55e);
  border-color: var(--dsw-alias-state-success-primary, #22c55e);
}
.dsh-agy-toggle:disabled {
  opacity: 0.55;
  cursor: default;
}
.dsh-agy-toggle-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  background: var(--dsw-alias-label-secondary, #9ca3af);
  transition: transform 140ms ease, background-color 140ms ease;
}
.dsh-agy-toggle[aria-checked="true"] .dsh-agy-toggle-thumb {
  transform: translateX(15px);
  background: #ffffff;
}

.dsh-agy-feedback {
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 11px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary, inherit);
  word-break: break-word;
}
.dsh-agy-feedback.is-error {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 55%, var(--dsw-alias-border-l1));
  color: var(--dsw-alias-state-error-primary, #ef4444);
}

/* Codex 代码审查卡片 */
.dsh-agy-review-box {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-top: 2px;
}
.dsh-agy-review-card {
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  overflow: hidden;
}
.dsh-agy-review-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
}
.dsh-agy-review-head-left {
  min-width: 0;
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
  cursor: pointer;
}
.dsh-agy-review-title {
  font-size: 11.5px;
  font-weight: 600;
}
.dsh-agy-review-summary {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-text-secondary));
  word-break: break-word;
}
.dsh-agy-review-actions {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
}
.dsh-agy-review-pre {
  margin: 0;
  padding: 8px 9px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary, var(--dsw-alias-text-primary));
  font-family: var(--dsw-alias-font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
  font-size: 11px;
  line-height: 1.48;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow-y: auto;
}

.dsh-agy-usage-foot {
  padding-top: 6px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}
`

    /**
     * 确保全局样式只注入一次到文档 head。
     */
    function ensureStyles() {
      if (typeof document === 'undefined' || !document.head) return
      let el = document.getElementById(STYLE_ID)
      if (!el) {
        el = document.createElement('style')
        el.id = STYLE_ID
        document.head.appendChild(el)
      }
      if (el.textContent !== CSS) el.textContent = CSS
    }

    /**
     * 从 RemoteResult 中取出成功值。
     *
     * @param {object} result - Remote 调用结果
     * @returns {unknown} 解包后的值
     */
    function unwrap(result) {
      if (result && typeof result === 'object' && 'ok' in result) {
        if (result.ok) return result.value
        const message = result.error?.message ?? result.error?.code ?? 'remote call failed'
        throw new Error(message)
      }
      return result
    }

    /**
     * 调用 Host 侧 dsh-agy-ui RPC 端点并解包结果。
     *
     * @param {object} ctx - 客户端上下文
     * @param {string} endpoint - 端点名
     * @param {unknown} [payload] - 参数载荷
     * @param {AbortSignal} [signal] - 超时或取消信号
     * @returns {Promise<unknown>} 解包后的返回值
     */
    async function callAgy(ctx, endpoint, payload = {}, signal) {
      const rpc = ctx.connection?.rpc
      if (!rpc || typeof rpc.call !== 'function') {
        throw new Error('DSH connection.rpc is unavailable')
      }
      return unwrap(await rpc.call(RPC_CHANNEL, endpoint, payload, signal))
    }

    /**
     * 把分组名称浓缩成胶囊短标签，避免顶栏过宽。
     *
     * @param {string} name - 分组全名
     * @returns {string} 短标签
     */
    function shortGroupLabel(name) {
      const lower = String(name ?? '').toLowerCase()
      if (lower.includes('codex')) return 'Codex'
      if (lower.includes('gemini')) return 'Gemini'
      if (lower.includes('claude')) return 'Claude'
      if (lower.includes('gpt')) return 'GPT'
      const first = String(name ?? '').trim().split(/\s+/)[0]
      return first ? first.slice(0, 8) : 'agy'
    }

    /**
     * 把分组里的窗口名转成本地化可读标签。
     *
     * @param {object} bucket - 额度桶
     * @param {(key: string, params?: object) => string} t - 翻译函数
     * @returns {string} 窗口标签
     */
    function bucketLabel(bucket, t) {
      if (bucket?.window === 'weekly') return t('每周额度')
      if (bucket?.window === '5h') return t('5 小时额度')
      return bucket?.name || bucket?.window || ''
    }

    /**
     * 格式化重置时间（相对倒计时 + 本地月日时分）。
     *
     * @param {string} iso - ISO 时间字符串
     * @param {(key: string, params?: object) => string} t - 翻译函数
     * @returns {string} 人类可读的重置时间
     */
    function formatResetTime(iso, t) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return iso
      const diffMs = date.getTime() - Date.now()
      const pad = (n) => String(n).padStart(2, '0')
      const localClock = `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
      if (diffMs <= 60_000) return `${t('即将重置')} (${localClock})`
      const totalMinutes = Math.floor(diffMs / 60_000)
      const days = Math.floor(totalMinutes / (60 * 24))
      const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
      const mins = totalMinutes % 60
      let rel = ''
      if (days > 0) rel = `${days}d ${hours}h`
      else if (hours > 0) rel = `${hours}h ${mins}m`
      else rel = `${mins}m`
      return t('{time} 重置', { time: `${rel} · ${localClock}` })
    }

    /**
     * 格式化上次更新的相对时间。
     *
     * @param {number | undefined} fetchedAt - 时间戳（毫秒）
     * @param {(key: string, params?: object) => string} t - 翻译函数
     * @returns {string} 相对时间文案
     */
    function formatUpdatedAt(fetchedAt, t) {
      if (typeof fetchedAt !== 'number') return ''
      const seconds = Math.max(0, Math.floor((Date.now() - fetchedAt) / 1000))
      if (seconds < 5) return t('更新于刚刚')
      if (seconds < 60) return t('更新于 {s} 秒前', { s: seconds })
      return t('更新于 {m} 分钟前', { m: Math.floor(seconds / 60) })
    }

    /**
     * 复制文本到剪贴板（优先 navigator.clipboard，回退隐藏 textarea）。
     *
     * @param {string} text - 待复制文本
     * @returns {Promise<boolean>} 是否成功
     */
    async function copyToClipboard(text) {
      if (!text) return false
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {
        // 回退到 execCommand。
      }
      if (typeof document === 'undefined' || !document.body) return false
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        return Boolean(ok)
      } catch {
        return false
      }
    }

    /**
     * 通用布尔开关行组件。
     *
     * @param {object} props - 属性
     * @returns {object} React 元素
     */
    function SwitchRow({ label, description, checked, disabled, onToggle, extraAction }) {
      return h('div', { className: 'dsh-agy-switch-row' },
        h('div', { className: 'dsh-agy-switch-info' },
          h('div', { className: 'dsh-agy-switch-title-line' },
            h('span', { className: 'dsh-agy-switch-label' }, label),
          ),
          description ? h('span', { className: 'dsh-agy-switch-desc' }, description) : null,
        ),
        h('div', { className: 'dsh-agy-switch-controls' },
          extraAction || null,
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': Boolean(checked),
            'aria-label': label,
            className: 'dsh-agy-toggle',
            disabled: Boolean(disabled),
            onClick: () => onToggle(!checked),
          }, h('span', { className: 'dsh-agy-toggle-thumb', 'aria-hidden': true })),
        ),
      )
    }

    // 同一客户端的会话顶栏共享快照和定时器，切换会话时保留刷新期限。
    function createUsageMonitor(ctx) {
      const listeners = new Set()
      let state = { loading: true, refreshing: false, snapshot: null, statusInfo: null }
      let nextAt = 0
      let lastAt = -Infinity
      let failures = 0
      let timer
      let cooldownTimer
      let disposeReset

      function publish(changes) {
        state = { ...state, ...changes }
        for (const notify of listeners) notify()
      }

      function updateStatus(status) {
        publish({ statusInfo: { ...state.statusInfo, ...status } })
      }

      function schedule() {
        clearTimeout(timer)
        if (!listeners.size || document.visibilityState === 'hidden' || state.refreshing) return
        timer = setTimeout(() => refresh(false), Math.max(0, nextAt - performance.now()))
      }

      function onReset() {
        if (failures) nextAt = Math.min(nextAt, lastAt + 15_000)
        schedule()
      }

      async function refresh(force) {
        if (!listeners.size || state.refreshing || document.visibilityState === 'hidden') return
        if (force && state.coolingDown) return
        if (!force && performance.now() - lastAt < 15_000) {
          schedule()
          return
        }
        clearTimeout(timer)
        const previousStatus = state.statusInfo
        publish({ refreshing: true })
        let changes
        try {
          const endpoint = force ? 'refresh-usage' : 'usage'
          const signal = AbortSignal.timeout(30_000)
          const snapshot = await callAgy(ctx, endpoint, { includeStatus: true }, signal)
          // 只重载页面、宿主仍为旧版本时，沿用原有的设置接口。
          const status = snapshot?.status ?? await callAgy(ctx, 'settings', {}, signal).catch(() => null)
          changes = { snapshot, rpcError: undefined }
          // 查询期间保存的开关和绑定优先于迟到的状态响应。
          if (status && state.statusInfo === previousStatus) changes.statusInfo = status
          failures = 0
        } catch (error) {
          changes = { rpcError: String(error?.message ?? error) }
          failures++
        } finally {
          lastAt = performance.now()
          const interval = CLIENT_SYNC_INTERVAL_MS * 2 ** Math.max(0, failures - 1)
          nextAt = lastAt + Math.min(interval, 300_000)
          if (force && listeners.size) {
            changes.coolingDown = true
            cooldownTimer = setTimeout(() => publish({ coolingDown: false }), 5_000)
          }
          publish({ ...changes, loading: false, refreshing: false })
          schedule()
        }
      }

      function subscribe(notify) {
        listeners.add(notify)
        if (listeners.size === 1) {
          document.addEventListener('visibilitychange', schedule)
          disposeReset = ctx.on?.('connection/reset', onReset)
          schedule()
        }
        return () => {
          listeners.delete(notify)
          if (listeners.size) return
          clearTimeout(timer)
          clearTimeout(cooldownTimer)
          if (state.coolingDown) publish({ coolingDown: false })
          document.removeEventListener('visibilitychange', schedule)
          if (typeof disposeReset === 'function') disposeReset()
        }
      }

      return { subscribe, getSnapshot: () => state, refresh, updateStatus }
    }

    /**
     * 顶栏实时额度胶囊 + 统一控制中心弹窗。
     *
     * 三大分区全部收口在此弹窗中，不触碰底部 composer dock：
     *   1. 顶栏摘要区：路由状态徽章 + 活跃子进程计数（AGY / Codex）+ 刷新额度按钮；
     *   2. 实时额度区：AGY 与 Codex 各组剩余额度进度条、低额度预警与重置倒计时；
     *   3. 功能开关与快捷操作区：6 个实时持久化开关 + 重置当前会话绑定 + 一键 Codex 代码审查。
     *
     * @param {object} props - 槽位传入属性 + ctx + t
     * @returns {object} React 组件
     */
    function UsageHeaderPill(props) {
      const { ctx, monitor, t: translate, sessionId } = props
      const t = translate ?? ((text) => text)
      const { snapshot, statusInfo, loading, refreshing, coolingDown, rpcError } =
        React.useSyncExternalStore(monitor.subscribe, monitor.getSnapshot)
      const [pendingSettings, setPendingSettings] = useState({})
      const settings = { ...DEFAULT_SETTINGS, ...statusInfo?.settings, ...pendingSettings }
      const [resettingBinding, setResettingBinding] = useState(false)
      const [reviewing, setReviewing] = useState(false)
      const [reviewResult, setReviewResult] = useState(null)
      const [reviewExpanded, setReviewExpanded] = useState(true)
      const [copied, setCopied] = useState(false)
      const [feedback, setFeedback] = useState(null)
      const [open, setOpen] = useState(false)
      const [pos, setPos] = useState({ top: 44, right: 16 })
      const buttonRef = useRef(null)
      const popoverRef = useRef(null)

      const syncRuntimeStatus = useCallback(async () => {
        try {
          const data = await callAgy(ctx, 'settings')
          monitor.updateStatus(data)
        } catch {
          // 状态拉取失败时保留已有展示。
        }
      }, [ctx, monitor])

      const updatePosition = useCallback(() => {
        const button = buttonRef.current
        if (!button || typeof window === 'undefined') return
        const rect = button.getBoundingClientRect()
        const top = Math.min(window.innerHeight - 80, Math.round(rect.bottom + 8))
        const right = Math.max(12, Math.round(window.innerWidth - rect.right))
        setPos({ top, right })
      }, [])

      // 展开弹窗时同步位置、拉取最新状态并绑定外部点击与 Esc 关闭。
      useEffect(() => {
        if (!open) return
        updatePosition()
        void monitor.refresh(false)
        const onPointerDown = (event) => {
          const target = event.target
          if (buttonRef.current?.contains(target)) return
          if (popoverRef.current?.contains(target)) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        const onResize = () => updatePosition()
        document.addEventListener('mousedown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        window.addEventListener('resize', onResize)
        return () => {
          document.removeEventListener('mousedown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('resize', onResize)
        }
      }, [open, updatePosition, monitor])

      const toggleSetting = useCallback(async (key, nextValue) => {
        setFeedback(null)
        setPendingSettings((prev) => ({ ...prev, [key]: nextValue }))
        try {
          const res = await callAgy(ctx, 'settings-update', { [key]: nextValue })
          monitor.updateStatus(res)
          if (key === 'routingEnabled' && nextValue === false && (res?.releasedDrivers ?? 0) > 0) {
            setFeedback({
              isError: false,
              text: t('已释放 {n} 个外部子进程', { n: res.releasedDrivers }),
            })
          } else if (key === 'agyEnabled' && nextValue === false && (res?.releasedDrivers ?? 0) > 0) {
            setFeedback({
              isError: false,
              text: t('已关闭 AGY 并释放 {n} 个子进程', { n: res.releasedDrivers }),
            })
          } else if (key === 'codexEnabled' && nextValue === false && (res?.releasedDrivers ?? 0) > 0) {
            setFeedback({
              isError: false,
              text: t('已关闭 Codex 并释放 {n} 个子进程', { n: res.releasedDrivers }),
            })
          }
          if ((key === 'agyEnabled' || key === 'codexEnabled') && nextValue === true) {
            void monitor.refresh(true)
          }
        } catch (error) {
          setFeedback({
            isError: true,
            text: `${t('保存失败')}: ${String(error?.message ?? error)}`,
          })
        } finally {
          setPendingSettings((prev) => {
            const next = { ...prev }
            delete next[key]
            return next
          })
        }
      }, [ctx, monitor, t])

      const handleResetBinding = useCallback(async () => {
        if (!sessionId) {
          setFeedback({ isError: false, text: t('当前会话暂无外部绑定') })
          return
        }
        setResettingBinding(true)
        setFeedback(null)
        try {
          const res = await callAgy(ctx, 'reset-binding', { sessionId })
          monitor.updateStatus({ drivers: res.drivers, bindingsCount: res.bindingsCount })
          setFeedback({
            isError: false,
            text: (res?.hadBinding || res?.closedDriver)
              ? t('已清除当前会话外部绑定，下轮开启新上下文')
              : t('当前会话暂无外部绑定'),
          })
        } catch (error) {
          setFeedback({
            isError: true,
            text: `${t('操作失败')}: ${String(error?.message ?? error)}`,
          })
        } finally {
          setResettingBinding(false)
        }
      }, [ctx, monitor, sessionId, t])

      const handleCodexReview = useCallback(async () => {
        setReviewing(true)
        setFeedback(null)
        setCopied(false)
        try {
          const payload = {}
          if (typeof sessionId === 'string' && sessionId) payload.sessionId = sessionId
          const res = await callAgy(ctx, 'codex-review', payload)
          setReviewResult(res)
          setReviewExpanded(true)
          void syncRuntimeStatus()
        } catch (error) {
          setReviewResult({
            status: 'error',
            summary: `${t('操作失败')}: ${String(error?.message ?? error)}`,
            report: '',
            changedFiles: [],
          })
          setReviewExpanded(true)
        } finally {
          setReviewing(false)
        }
      }, [ctx, sessionId, syncRuntimeStatus, t])

      const handleCopyReport = useCallback(async () => {
        const text = reviewResult?.report || reviewResult?.summary || ''
        if (!text) return
        const ok = await copyToClipboard(text)
        if (ok) {
          setCopied(true)
          setTimeout(() => setCopied(false), 1800)
        }
      }, [reviewResult])

      const threshold = snapshot?.threshold ?? DEFAULT_LOW_THRESHOLD
      const thresholdPct = Math.round(threshold * 100)
      const routingOn = settings.routingEnabled !== false
      const agyOn = settings.agyEnabled !== false
      const codexOn = settings.codexEnabled !== false
      const anyEngineOn = agyOn || codexOn
      const activeExternal = routingOn && anyEngineOn

      const cliStatus = statusInfo?.cliStatus
      const agyInstalled = cliStatus?.agy ? Boolean(cliStatus.agy.installed) : true
      const codexInstalled = cliStatus?.codex ? Boolean(cliStatus.codex.installed) : true
      const bothMissing = cliStatus && !agyInstalled && !codexInstalled

      const rawGroups = Array.isArray(snapshot?.groups) ? snapshot.groups : []
      const groups = rawGroups.filter((group) => {
        const isCodex = group.source === 'codex' || String(group.name ?? '').toLowerCase().includes('codex')
        return isCodex ? (codexOn && codexInstalled) : (agyOn && agyInstalled)
      })
      const hasData = Boolean(activeExternal && snapshot?.ready && groups.length > 0)
      const isLow = Boolean(hasData && groups.some((group) => group.hasLowQuota))
      const errorText = activeExternal ? (rpcError || snapshot?.error) : undefined

      const agyCount = statusInfo?.drivers?.agy ?? 0
      const codexCount = statusInfo?.drivers?.codex ?? 0
      const procSegments = []
      if (agyOn) procSegments.push(`AGY: ${agyCount}`)
      if (codexOn) procSegments.push(`Codex: ${codexCount}`)
      const procBadgeText = procSegments.length > 0 ? procSegments.join(' · ') : t('外部引擎已关闭')

      const missingHints = []
      if (agyOn && !agyInstalled) {
        missingHints.push({
          key: 'agy',
          title: t('未检测到 agy CLI'),
          text: t('请先安装 Antigravity CLI 并运行 agy login（或在插件设置中配置 agyPath）'),
        })
      }
      if (codexOn && !codexInstalled) {
        missingHints.push({
          key: 'codex',
          title: t('未检测到 codex CLI'),
          text: t('请运行 npm i -g @openai/codex && codex login（或在插件设置中配置 codexPath）'),
        })
      }
      if (bothMissing && missingHints.length === 0) {
        missingHints.push({
          key: 'agy',
          title: t('未检测到 agy CLI'),
          text: t('请先安装 Antigravity CLI 并运行 agy login（或在插件设置中配置 agyPath）'),
        })
        missingHints.push({
          key: 'codex',
          title: t('未检测到 codex CLI'),
          text: t('请运行 npm i -g @openai/codex && codex login（或在插件设置中配置 codexPath）'),
        })
      }

      const pillClasses = [
        'dsh-agy-usage-pill',
        loading && activeExternal && !hasData ? 'is-loading' : '',
        activeExternal && !hasData && errorText && missingHints.length === 0 ? 'is-error' : '',
        !activeExternal ? 'is-paused' : '',
        isLow ? 'is-low' : '',
        open ? 'is-open' : '',
      ].filter(Boolean).join(' ')

      const statusTooltipLine = activeExternal
        ? `${t('路由已启用')} · ${t('子进程')} ${procBadgeText}`
        : t('外部引擎已关闭')
      const tooltipLines = hasData
        ? [
            statusTooltipLine,
            ...groups.map((group) => `${group.name}: ${group.buckets.map((b) => `${bucketLabel(b, t)} ${b.remainingPercent}%`).join(' / ')}`),
            isLow ? `${t('低额度预警')} (${t('低于 {p}%', { p: thresholdPct })})` : t('点击打开控制中心与额度详情'),
          ]
        : [
            statusTooltipLine,
            errorText && missingHints.length === 0 ? `${t('读取失败')}: ${errorText}` : t('点击打开控制中心与额度详情'),
          ]

      const pillLabelFallback = () => {
        if (!activeExternal) return t('外部引擎已关闭')
        if (missingHints.length > 0 && groups.length === 0) {
          if (bothMissing) return t('未检测到任何外部 CLI')
          return missingHints[0].title
        }
        return loading ? '…' : '!'
      }

      const pillContent = hasData
        ? h('span', { className: 'dsh-agy-usage-segs' },
            ...groups.flatMap((group, index) => {
              const items = []
              if (index > 0) items.push(h('span', { className: 'dsh-agy-usage-sep', key: `sep-${index}` }, '·'))
              items.push(h('span', {
                key: group.name,
                className: group.hasLowQuota ? 'dsh-agy-usage-seg-low' : undefined,
              }, `${shortGroupLabel(group.name)} ${group.minRemainingPercent}%`))
              return items
            }),
          )
        : h('span', null, pillLabelFallback())

      const popoverNode = open
        ? h('div', {
            ref: popoverRef,
            className: 'dsh-agy-popover',
            role: 'dialog',
            'aria-label': t('agy 实时额度'),
            style: ReactDOM?.createPortal
              ? { position: 'fixed', top: `${pos.top}px`, right: `${pos.right}px` }
              : { position: 'absolute', top: 'calc(100% + 8px)', right: 0 },
          },
            // 分区 1：顶栏摘要区
            h('div', { className: 'dsh-agy-summary-bar' },
              h('div', { className: 'dsh-agy-summary-top' },
                h('span', { className: 'dsh-agy-summary-title' }, t('agy 实时额度')),
                h('button', {
                  type: 'button',
                  className: 'dsh-agy-button',
                  disabled: refreshing || coolingDown,
                  onClick: () => void monitor.refresh(true),
                }, refreshing ? t('刷新中…') : t('刷新额度')),
              ),
              h('div', { className: 'dsh-agy-summary-meta' },
                h('span', { className: `dsh-agy-badge ${activeExternal ? 'is-on' : 'is-off'}` },
                  h('span', { className: 'dsh-agy-badge-dot', 'aria-hidden': true }),
                  activeExternal ? t('路由已启用') : t('外部引擎已关闭'),
                ),
                activeExternal ? h('span', { className: 'dsh-agy-badge' }, procBadgeText) : null,
                isLow
                  ? h('span', { className: 'dsh-agy-usage-warn-badge' }, `⚠ ${t('低于 {p}%', { p: thresholdPct })}`)
                  : null,
              ),
            ),

            // 可滚动主体（分区 2 + 分区 3）
            h('div', { className: 'dsh-agy-popover-body' },
              // 分区 2：实时额度区
              h('div', { className: 'dsh-agy-section' },
                h('div', { className: 'dsh-agy-section-head' },
                  h('span', { className: 'dsh-agy-section-title' }, t('实时额度')),
                  snapshot?.fetchedAt
                    ? h('span', { className: 'dsh-agy-section-sub' }, formatUpdatedAt(snapshot.fetchedAt, t))
                    : null,
                ),
                hasData
                  ? h('div', { className: 'dsh-agy-usage-groups' },
                      groups.map((group) => {
                        const isCodex = group.source === 'codex' || String(group.name ?? '').toLowerCase().includes('codex')
                        return h('div', {
                          key: group.name,
                          className: `dsh-agy-usage-group${isCodex ? ' is-codex' : ''}${group.hasLowQuota ? ' is-low' : ''}`,
                        },
                          h('div', { className: 'dsh-agy-usage-group-head' },
                            h('div', { className: 'dsh-agy-usage-group-title-wrap' },
                              h('span', { className: 'dsh-agy-usage-group-name' }, group.name),
                              h('span', {
                                className: `dsh-agy-usage-source-tag${isCodex ? ' is-codex' : ''}`,
                              }, isCodex ? 'Codex' : 'AGY'),
                            ),
                            group.hasLowQuota
                              ? h('span', { className: 'dsh-agy-usage-warn-badge' }, t('低额度预警'))
                              : null,
                          ),
                          group.description
                            ? h('div', { className: 'dsh-agy-usage-group-desc' }, group.description)
                            : null,
                          h('div', { className: 'dsh-agy-usage-buckets' },
                            group.buckets.map((bucket) => h('div', { key: bucket.id },
                              h('div', { className: 'dsh-agy-usage-bucket-row' },
                                h('span', { className: 'dsh-agy-usage-bucket-name' }, bucketLabel(bucket, t)),
                                h('span', {
                                  className: `dsh-agy-usage-bucket-val${bucket.low ? ' is-low' : ''}`,
                                }, `${bucket.remainingPercent}%`),
                              ),
                              h('div', { className: 'dsh-agy-usage-bar' },
                                h('div', {
                                  className: `dsh-agy-usage-bar-fill${bucket.low ? ' is-low' : ''}`,
                                  style: { width: `${Math.max(0, Math.min(100, bucket.remainingPercent))}%` },
                                }),
                              ),
                              h('div', { className: 'dsh-agy-usage-bucket-meta' },
                                h('span', null, formatResetTime(bucket.resetTime, t)),
                                bucket.low ? h('span', { className: 'dsh-agy-usage-seg-low' }, t('低于 {p}%', { p: thresholdPct })) : null,
                              ),
                            )),
                          ),
                        )
                      }),
                    )
                  : (!activeExternal
                      ? h('div', { className: 'dsh-agy-hint' }, t('外部引擎已关闭'))
                      : (missingHints.length > 0
                          ? null
                          : h('div', { className: 'dsh-agy-hint' },
                              loading ? t('加载中…') : (errorText ? `${t('读取失败')}: ${errorText}` : t('暂无额度数据')),
                            ))),
                missingHints.map((hint) => h('div', { key: hint.key, className: 'dsh-agy-feedback' },
                  h('strong', null, `${hint.title}：`),
                  hint.text,
                )),
                hasData && (snapshot?.stale || errorText)
                  ? h('div', { className: 'dsh-agy-usage-stale' }, `${t('已过期缓存')}${errorText ? `：${errorText}` : ''}`)
                  : null,
              ),

              h('div', { className: 'dsh-agy-divider' }),

              // 分区 3：功能开关与快捷操作区
              h('div', { className: 'dsh-agy-section' },
                h('div', { className: 'dsh-agy-section-head' },
                  h('span', { className: 'dsh-agy-section-title' }, t('功能开关与快捷操作')),
                ),
                h('div', { className: 'dsh-agy-switches' },
                  h(SwitchRow, {
                    label: t('启用 Gemini / Antigravity (agy)'),
                    description: t('注册 Antigravity 模型组、ACP 路由与实时额度'),
                    checked: settings.agyEnabled,
                    disabled: 'agyEnabled' in pendingSettings,
                    onToggle: (v) => void toggleSetting('agyEnabled', v),
                  }),
                  h(SwitchRow, {
                    label: t('启用 ChatGPT Plus (Codex)'),
                    description: t('注册 Codex 模型组、路由、额度与代码审查'),
                    checked: settings.codexEnabled,
                    disabled: 'codexEnabled' in pendingSettings,
                    onToggle: (v) => void toggleSetting('codexEnabled', v),
                  }),
                  h(SwitchRow, {
                    label: t('条件路由总开关'),
                    description: t('关闭后全部走原生 agent-loop 并立即释放子进程'),
                    checked: settings.routingEnabled,
                    disabled: 'routingEnabled' in pendingSettings,
                    onToggle: (v) => void toggleSetting('routingEnabled', v),
                  }),
                  h(SwitchRow, {
                    label: t('图片/截图透传'),
                    description: t('将消息中的截图/图片透传给 AGY 与 Codex'),
                    checked: settings.imagePassthrough,
                    disabled: 'imagePassthrough' in pendingSettings,
                    onToggle: (v) => void toggleSetting('imagePassthrough', v),
                  }),
                  h(SwitchRow, {
                    label: t('重启续聊记忆'),
                    description: t('持久化外部会话 ID，重启后优先续接上下文'),
                    checked: settings.resumeBindings,
                    disabled: 'resumeBindings' in pendingSettings,
                    onToggle: (v) => void toggleSetting('resumeBindings', v),
                    extraAction: h('button', {
                      type: 'button',
                      className: 'dsh-agy-button dsh-agy-button-mini',
                      disabled: resettingBinding || !sessionId,
                      onClick: () => void handleResetBinding(),
                    }, resettingBinding ? t('重置中…') : t('重置当前会话')),
                  }),
                  h(SwitchRow, {
                    label: t('共享 Mnemon 记忆'),
                    description: t('首轮注入工作区 Mnemon 长期记忆与项目档案'),
                    checked: settings.shareMnemonMemory,
                    disabled: 'shareMnemonMemory' in pendingSettings,
                    onToggle: (v) => void toggleSetting('shareMnemonMemory', v),
                  }),
                  h(SwitchRow, {
                    label: t('跟随 DSH 权限模式'),
                    description: t('同步只读 / 写工作区 / 全权与计划模式'),
                    checked: settings.followDshPermissions,
                    disabled: 'followDshPermissions' in pendingSettings,
                    onToggle: (v) => void toggleSetting('followDshPermissions', v),
                  }),
                  codexOn
                    ? h(SwitchRow, {
                        label: t('Codex 极速模式'),
                        description: t('启用 ultrafast_mode 优先加速通道'),
                        checked: settings.codexUltrafast,
                        disabled: 'codexUltrafast' in pendingSettings,
                        onToggle: (v) => void toggleSetting('codexUltrafast', v),
                      })
                    : null,
                ),

                feedback
                  ? h('div', {
                      className: `dsh-agy-feedback${feedback.isError ? ' is-error' : ''}`,
                      role: 'status',
                    }, feedback.text)
                  : null,

                // 快捷操作：一键 Codex 代码审查（仅在 Codex 启用时显示）
                codexOn
                  ? h('div', { className: 'dsh-agy-review-box' },
                      h('button', {
                        type: 'button',
                        className: 'dsh-agy-button dsh-agy-button-primary',
                        disabled: reviewing || !codexInstalled,
                        onClick: () => void handleCodexReview(),
                      }, reviewing ? t('代码审查中…') : t('一键 Codex 代码审查')),

                      reviewResult
                        ? h('div', { className: 'dsh-agy-review-card' },
                            h('div', { className: 'dsh-agy-review-head' },
                              h('div', {
                                className: 'dsh-agy-review-head-left',
                                onClick: () => setReviewExpanded((prev) => !prev),
                              },
                                h('span', { className: 'dsh-agy-review-title' }, t('审查报告')),
                                h('span', { className: 'dsh-agy-review-summary' }, reviewResult.summary || ''),
                              ),
                              h('div', { className: 'dsh-agy-review-actions' },
                                (reviewResult.report || reviewResult.summary)
                                  ? h('button', {
                                      type: 'button',
                                      className: 'dsh-agy-button dsh-agy-button-mini',
                                      onClick: () => void handleCopyReport(),
                                    }, copied ? t('已复制') : t('复制报告'))
                                  : null,
                                reviewResult.report
                                  ? h('button', {
                                      type: 'button',
                                      className: 'dsh-agy-button dsh-agy-button-mini',
                                      onClick: () => setReviewExpanded((prev) => !prev),
                                    }, reviewExpanded ? t('收起报告') : t('展开报告'))
                                  : null,
                              ),
                            ),
                            reviewExpanded && reviewResult.report
                              ? h('pre', { className: 'dsh-agy-review-pre' }, reviewResult.report)
                              : null,
                          )
                        : null,
                    )
                  : null,
              ),

              h('div', { className: 'dsh-agy-usage-foot' },
                h('span', null, t('60 秒缓存 · 每轮对话后自动更新')),
              ),
            ),
          )
        : null

      return h('div', { className: 'dsh-agy-usage-anchor' },
        h('button', {
          ref: buttonRef,
          type: 'button',
          className: pillClasses,
          title: tooltipLines.join('\n'),
          'aria-label': t('agy 实时额度'),
          'aria-expanded': open,
          'aria-haspopup': 'dialog',
          'data-testid': 'dsh-agy-usage-pill',
          onClick: () => setOpen((previous) => !previous),
        },
          h('span', { className: 'dsh-agy-usage-dot', 'aria-hidden': true }),
          pillContent,
        ),
        popoverNode && ReactDOM?.createPortal && typeof document !== 'undefined' && document.body
          ? ReactDOM.createPortal(popoverNode, document.body)
          : popoverNode,
      )
    }

    /**
     * 客户端插件入口（严禁给只读 ctx Proxy 赋值；仅注册顶栏胶囊槽位，不触碰底部 dock）。
     *
     * @param {object} ctx - 客户端上下文
     */
    function apply(ctx) {
      ensureStyles()
      ctx.effect(() => ctx.locale?.register(ID, { zh: ZH, en: EN }))
      const translate = ctx.locale?.bind(ID) ?? ((text) => text)
      const monitor = createUsageMonitor(ctx)

      ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: `${ID}.usage`,
        order: 30,
      }, (slotProps) => h(UsageHeaderPill, { ...(slotProps ?? {}), ctx, monitor, t: translate }))))
    }

    return {
      name: ID,
      inject: ['slots', 'locale', 'connection'],
      apply,
    }
  },
})
