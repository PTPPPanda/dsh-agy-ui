<#
.SYNOPSIS
  在「AGY 条件路由（Gemini→AGY，其他→原生）」与「原版 DeepSeek（全部走原生 agent-loop）」之间一键切换。

.DESCRIPTION
  本脚本只改本插件自己的 cordis.patch.yml，不删除插件、不直接手改 profile 的任何文件：
    · 切到原版：保持内置 agent-loop 启用，停用 dsh-agy-ui 条件接管（disabled: true / routingEnabled: false）；
    · 切到 AGY：保持内置 agent-loop 启用，启用 dsh-agy-ui 条件路由（移除 disabled，routingEnabled: true）。
  两种状态都会先备份 patch 文件。改完后重启 DSH（或重载 profile）即生效。

.PARAMETER Mode
  不指定时自动判定当前状态并切到相反状态；也可显式指定 restore / enable。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\toggle-agy-runtime.ps1
  powershell -ExecutionPolicy Bypass -File .\toggle-agy-runtime.ps1 -Mode restore
#>
[CmdletBinding()]
param(
  [ValidateSet('auto', 'restore', 'enable')]
  [string]$Mode = 'auto'
)

$ErrorActionPreference = 'Stop'

$ScriptRoot = $PSScriptRoot
$PatchPath = Join-Path (Split-Path -Parent $ScriptRoot) 'cordis.patch.yml'

if (-not (Test-Path $PatchPath)) {
  throw "找不到补丁文件：$PatchPath"
}

$Content = Get-Content -Path $PatchPath -Raw -Encoding UTF8

# dsh-agy-ui 未被 disabled 且 routingEnabled 非 false = 当前处于 AGY 条件路由启用状态。
$PluginDisabled = $Content -match '(?m)^\s*-\s*id:\s*dsh-agy-ui\s*$[\s\S]{0,400}?^\s*disabled:\s*true\s*$'
$RoutingDisabled = $Content -match '(?m)^\s*routingEnabled:\s*false\s*$'
$AgyActive = (-not $PluginDisabled) -and (-not $RoutingDisabled)

if ($Mode -eq 'auto') {
  $Target = if ($AgyActive) { 'restore' } else { 'enable' }
} else {
  $Target = $Mode
}

Write-Host "当前状态：$(if ($AgyActive) { 'AGY 条件路由已启用（Gemini→agy，其他→原生）' } else { '原版 DeepSeek（全部走原生 agent-loop）' })" -ForegroundColor DarkGray
Write-Host "目标状态：$(if ($Target -eq 'restore') { '原版 DeepSeek（全部走原生 agent-loop）' } else { 'AGY 条件路由启用（Gemini→agy，其他→原生）' })" -ForegroundColor DarkGray
Write-Host ''

$TargetScript = if ($Target -eq 'restore') {
  Join-Path $ScriptRoot 'restore-original-deepseek.ps1'
} else {
  Join-Path $ScriptRoot 'enable-agy-runtime.ps1'
}

& $TargetScript -Force
exit $LASTEXITCODE
