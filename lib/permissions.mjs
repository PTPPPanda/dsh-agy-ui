/**
 * DSH 权限预设与计划模式读取 + AGY ACP / Codex App Server 双端映射。
 *
 * 读取来源（全只读，不修改 DSH 会话日志）：
 *   1. `session.events` / `session.log` 折叠：
 *      - `permission/preset` (`event.data.preset`)
 *      - `sandbox/mode` (`event.data.mode`: `'read-only' | 'workspace-write' | 'danger-full-access'`)
 *      - `approval/policy` (`event.data.policy`: `'ask' | 'never' | ...`)
 *      - `plan/mode` (`event.data.active`: boolean)
 *   2. 可选 Cordis 服务补充：
 *      - `ctx.get('permissionPresets')?.current(events)`
 *      - `ctx.get('planMode')?.get(agent)`（含尚未落盘的 `pending` 切换意图）
 */

const VALID_SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

/** 明显危险的命令匹配（仅在只读 / 计划 / 非全权模式下作为安全护栏）。 */
const READONLY_FORBIDDEN_CMD_RE = /\b(rm|rmdir|del|erase|mv|move|cp|copy|mkdir|touch|chmod|chown|git\s+(add|commit|push|reset|checkout|rebase|merge|clean|stash\s+drop)|npm\s+(install|uninstall|publish)|pnpm\s+(add|remove)|pip\s+install|sed\s+-i|tee\b|Set-Content|Add-Content|Remove-Item|New-Item|Move-Item|Rename-Item)\b|[>|]\s*[^\s|]/i

/**
 * 读取指定 DSH Agent 当前的权限预设与计划模式状态。
 *
 * @param {object} agent - DSH Agent 实例
 * @param {object} [ctx] - DSH Cordis 上下文
 * @returns {{preset: string, sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access', approvalPolicy: string, planMode: boolean}} 权限状态
 */
export function readDshPermissionState(agent, ctx) {
  const session = agent?.session
  const rawEvents = session?.events ?? session?.log ?? session?.data?.events ?? []
  const events = Array.isArray(rawEvents) ? rawEvents : (typeof rawEvents?.[Symbol.iterator] === 'function' ? [...rawEvents] : [])

  let preset
  let sandboxMode
  let approvalPolicy
  let planMode = false

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'permission/preset' && typeof event.data?.preset === 'string') {
      preset = event.data.preset
    } else if (event.type === 'sandbox/mode' && typeof event.data?.mode === 'string') {
      sandboxMode = event.data.mode
    } else if (event.type === 'approval/policy' && typeof event.data?.policy === 'string') {
      approvalPolicy = event.data.policy
    } else if (event.type === 'plan/mode' && typeof event.data?.active === 'boolean') {
      planMode = event.data.active
    }
  }

  // 若宿主挂载了 permissionPresets 服务，读取其推导的当前预设作为补充。
  try {
    const presetService = ctx?.get?.('permissionPresets') ?? ctx?.permissionPresets
    if (!preset && presetService && typeof presetService.current === 'function') {
      preset = presetService.current(events)
    }
    if (!sandboxMode && preset && presetService?.presets?.[preset]?.sandbox) {
      sandboxMode = presetService.presets[preset].sandbox
    }
    if (!approvalPolicy && preset && presetService?.presets?.[preset]?.approval) {
      approvalPolicy = presetService.presets[preset].approval
    }
  } catch {
    // 可选服务读取异常时忽略。
  }

  // 若宿主挂载了 planMode 服务，合并尚未落盘的 pending 切换状态。
  try {
    const planService = ctx?.get?.('planMode') ?? ctx?.planMode
    if (planService && typeof planService.get === 'function') {
      const info = planService.get(agent)
      if (typeof info?.pending === 'boolean') planMode = info.pending
      else if (typeof info?.active === 'boolean') planMode = info.active
    }
  } catch {
    // 忽略。
  }

  // 依据 preset 兜底归一化 sandboxMode。
  if (!VALID_SANDBOX_MODES.has(sandboxMode)) {
    if (preset === 'read-only' || preset === 'danger-full-access' || preset === 'workspace-write') {
      sandboxMode = preset
    } else {
      sandboxMode = 'workspace-write'
    }
  }

  const normalizedPreset = typeof preset === 'string' && preset ? preset : sandboxMode
  const normalizedApproval = typeof approvalPolicy === 'string' && approvalPolicy
    ? approvalPolicy
    : (sandboxMode === 'danger-full-access' ? 'never' : 'ask')

  return {
    preset: normalizedPreset,
    sandboxMode,
    approvalPolicy: normalizedApproval,
    planMode: Boolean(planMode),
  }
}

/**
 * 将 DSH 权限与计划模式映射为 AGY ACP 控制策略。
 *
 * @param {{preset?: string, sandboxMode?: string, approvalPolicy?: string, planMode?: boolean} | undefined} state - DSH 权限状态
 * @param {{followDshPermissions?: boolean, autoApprove?: boolean}} [options] - 开关选项
 * @returns {{modeId: 'plan' | 'default' | 'accept-edits', readOnly: boolean, allowWrite: boolean, allowExec: boolean, allowAll: boolean}} AGY 策略
 */
export function mapToAgyPermissionPolicy(state, options = {}) {
  const autoApprove = options.autoApprove ?? true
  if (options.followDshPermissions === false || !state) {
    return {
      modeId: 'default',
      readOnly: false,
      allowWrite: autoApprove,
      allowExec: autoApprove,
      allowAll: autoApprove,
    }
  }

  if (state.planMode) {
    return {
      modeId: 'plan',
      readOnly: true,
      allowWrite: false,
      allowExec: false,
      allowAll: false,
    }
  }

  if (state.sandboxMode === 'read-only' || state.preset === 'read-only') {
    return {
      modeId: 'default',
      readOnly: true,
      allowWrite: false,
      allowExec: false,
      allowAll: false,
    }
  }

  if (state.sandboxMode === 'danger-full-access' || state.preset === 'danger-full-access') {
    return {
      modeId: 'accept-edits',
      readOnly: false,
      allowWrite: true,
      allowExec: true,
      allowAll: true,
    }
  }

  // workspace-write
  const allowAuto = state.approvalPolicy === 'never' || autoApprove
  return {
    modeId: allowAuto ? 'accept-edits' : 'default',
    readOnly: false,
    allowWrite: allowAuto,
    allowExec: allowAuto,
    allowAll: allowAuto,
  }
}

/**
 * 判断一条 AGY ACP `session/request_permission` 请求在给定策略下是否应放行。
 *
 * @param {any} params - ACP 权限请求参数
 * @param {ReturnType<typeof mapToAgyPermissionPolicy>} policy - 映射后的 AGY 策略
 * @returns {boolean} 是否批准
 */
export function shouldApproveAgyPermission(params, policy) {
  if (!policy) return true
  if (policy.allowAll) return true

  const toolCall = params?.toolCall ?? {}
  const kind = String(toolCall.kind ?? params?.kind ?? '').toLowerCase()
  const title = String(toolCall.title ?? toolCall.name ?? '').toLowerCase()
  const rawInput = toolCall.rawInput ?? {}
  const commandText = typeof rawInput?.command === 'string'
    ? rawInput.command
    : (typeof rawInput?.CommandLine === 'string' ? rawInput.CommandLine : '')

  // 只读 / 计划模式：仅放行明确只读操作，拒绝一切写文件与危险命令。
  if (policy.readOnly) {
    if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') {
      return true
    }
    if (kind === 'edit' || kind === 'delete' || kind === 'write' || kind === 'move') {
      return false
    }
    if (kind === 'execute' || commandText) {
      if (!commandText) return false
      return !READONLY_FORBIDDEN_CMD_RE.test(commandText)
    }
    if (/(write|edit|delete|remove|patch|create|exec|run|shell|bash|powershell)/i.test(title)) {
      return false
    }
    return true
  }

  if ((kind === 'edit' || kind === 'write' || kind === 'delete') && !policy.allowWrite) {
    return false
  }
  if (kind === 'execute' && !policy.allowExec) {
    return false
  }
  return policy.allowWrite || policy.allowExec
}

/**
 * 将 DSH 权限与计划模式映射为 Codex App Server 控制策略。
 *
 * @param {{preset?: string, sandboxMode?: string, approvalPolicy?: string, planMode?: boolean} | undefined} state - DSH 权限状态
 * @param {{followDshPermissions?: boolean, autoApprove?: boolean, cwd?: string}} [options] - 开关选项
 * @returns {{sandbox: 'read-only' | 'workspace-write' | 'danger-full-access', sandboxPolicy: object, approvalPolicy: 'on-request' | 'never', planMode: boolean, readOnly: boolean, allowFileApproval: boolean, allowCommandApproval: boolean}} Codex 策略
 */
export function mapToCodexPermissionPolicy(state, options = {}) {
  const autoApprove = options.autoApprove ?? true
  const cwd = typeof options.cwd === 'string' && options.cwd.trim() ? options.cwd.trim() : undefined

  if (options.followDshPermissions === false || !state) {
    return {
      sandbox: 'workspace-write',
      sandboxPolicy: {
        type: 'workspaceWrite',
        ...(cwd ? { writableRoots: [cwd] } : {}),
        networkAccess: false,
      },
      approvalPolicy: 'on-request',
      planMode: false,
      readOnly: false,
      allowFileApproval: autoApprove,
      allowCommandApproval: autoApprove,
    }
  }

  if (state.planMode) {
    return {
      sandbox: 'read-only',
      sandboxPolicy: {
        type: 'readOnly',
        networkAccess: false,
      },
      approvalPolicy: 'on-request',
      planMode: true,
      readOnly: true,
      allowFileApproval: false,
      allowCommandApproval: false,
    }
  }

  if (state.sandboxMode === 'read-only' || state.preset === 'read-only') {
    return {
      sandbox: 'read-only',
      sandboxPolicy: {
        type: 'readOnly',
        networkAccess: false,
      },
      approvalPolicy: 'on-request',
      planMode: false,
      readOnly: true,
      allowFileApproval: false,
      allowCommandApproval: false,
    }
  }

  if (state.sandboxMode === 'danger-full-access' || state.preset === 'danger-full-access') {
    return {
      sandbox: 'danger-full-access',
      sandboxPolicy: {
        type: 'dangerFullAccess',
      },
      approvalPolicy: 'never',
      planMode: false,
      readOnly: false,
      allowFileApproval: true,
      allowCommandApproval: true,
    }
  }

  // workspace-write
  const neverAsk = state.approvalPolicy === 'never'
  return {
    sandbox: 'workspace-write',
    sandboxPolicy: {
      type: 'workspaceWrite',
      ...(cwd ? { writableRoots: [cwd] } : {}),
      networkAccess: false,
    },
    approvalPolicy: neverAsk ? 'never' : 'on-request',
    planMode: false,
    readOnly: false,
    allowFileApproval: neverAsk || autoApprove,
    allowCommandApproval: neverAsk || autoApprove,
  }
}

/**
 * 判断一条 Codex 命令审批请求在给定策略下是否应批准。
 *
 * @param {any} params - Codex 命令审批参数
 * @param {ReturnType<typeof mapToCodexPermissionPolicy>} policy - 映射后的 Codex 策略
 * @returns {boolean} 是否批准
 */
export function shouldApproveCodexCommand(params, policy) {
  if (!policy) return true
  if (policy.allowCommandApproval) return true
  if (policy.readOnly) {
    const cmd = typeof params?.command === 'string'
      ? params.command
      : (Array.isArray(params?.command) ? params.command.join(' ') : '')
    if (!cmd) return false
    return !READONLY_FORBIDDEN_CMD_RE.test(cmd)
  }
  return false
}
