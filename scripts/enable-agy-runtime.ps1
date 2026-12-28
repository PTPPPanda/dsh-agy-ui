<#
.SYNOPSIS
  启用 dsh-agy-ui 模型感知条件路由（Gemini/AGY 走 agy acp，其他模型走原生 agent-loop）。

.DESCRIPTION
  本脚本只改本插件自己的 cordis.patch.yml，不直接手改 profile 的任何文件：
    - 保持内置 agent-loop 启用（不添加 agent-loop: disabled: true，若存在历史遗留则清理）；
    - 移除 dsh-agy-ui 行上的 disabled 标记，并将 routingEnabled 置为 true。
  改动前会先备份 patch 文件。改完后重启 DSH（或重载 profile）即生效。
#>
[CmdletBinding()]
param(
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

$PatchPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'cordis.patch.yml'

if (-not (Test-Path $PatchPath)) {
  throw "找不到补丁文件：$PatchPath"
}

$Content = Get-Content -Path $PatchPath -Raw -Encoding UTF8

$HasAgentLoopDisable = $Content -match '(?m)^\s*-\s*id:\s*agent-loop\s*$'
$PluginDisabled = $Content -match '(?m)^\s*-\s*id:\s*dsh-agy-ui\s*$[\s\S]{0,400}?^\s*disabled:\s*true\s*$'
$RoutingDisabled = $Content -match '(?m)^\s*routingEnabled:\s*false\s*$'

if (-not $HasAgentLoopDisable -and -not $PluginDisabled -and -not $RoutingDisabled -and -not $Force) {
  Write-Host '当前已经是 AGY 条件路由启用状态（原生 agent-loop 启用，Gemini/AGY 走 agy acp），无需切换。' -ForegroundColor Yellow
  exit 0
}

$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupPath = "$PatchPath.bak-$Stamp"
Copy-Item -Path $PatchPath -Destination $BackupPath -Force
Write-Host "已备份补丁：$BackupPath" -ForegroundColor DarkGray

$Lines = $Content -split "`r?`n"
$Output = New-Object System.Collections.Generic.List[string]

for ($i = 0; $i -lt $Lines.Count; $i++) {
  $line = $Lines[$i]

  # 清理任何历史遗留的「禁用 agent-loop」块，确保原生 agent-loop 始终保持启用。
  if ($line -match '^\s*-\s*id:\s*agent-loop\s*$') {
    $j = $i + 1
    while ($j -lt $Lines.Count -and $Lines[$j] -notmatch '^\s*-\s*(id|insert)\s*:') {
      if ($Lines[$j] -match '^\s*disabled:\s*true\s*$') {
        $j++
        break
      }
      $j++
    }
    $i = $j - 1
    continue
  }

  $Output.Add($line)
}

$NewContent = ($Output -join "`r`n")

# 移除 dsh-agy-ui 行上的 disabled 标记。
$NewContent = $NewContent -replace '(?m)^(\s*-\s*id:\s*dsh-agy-ui\s*)\r?\n\s*disabled:\s*true\s*$', '$1'

# 将 routingEnabled 置为 true。
if ($NewContent -match '(?m)^(\s*)routingEnabled:\s*(true|false)\s*$') {
  $NewContent = $NewContent -replace '(?m)^(\s*)routingEnabled:\s*(true|false)\s*$', '${1}routingEnabled: true'
} elseif ($NewContent -match '(?m)^(\s*)config:\s*$') {
  $NewContent = $NewContent -replace '(?m)^(\s*)config:\s*$', "`$1config:`r`n`$1  routingEnabled: true"
}

[System.IO.File]::WriteAllText($PatchPath, $NewContent, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ''
Write-Host '已启用 dsh-agy-ui 模型感知条件路由：' -ForegroundColor Green
Write-Host '  · 内置 agent-loop 保持启用（DeepSeek、MiniMax 等非 Gemini 模型直接走原生 loop）'
Write-Host '  · dsh-agy-ui 已启用（routingEnabled: true），Gemini / AGY 模型由 agy acp 单循环驱动'
Write-Host ''
Write-Host '请重启 DeepSeek Harness（或重载 profile）使改动生效。' -ForegroundColor Cyan
