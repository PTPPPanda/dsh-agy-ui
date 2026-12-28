<#
.SYNOPSIS
  一键切回原版 DeepSeek Harness（停用 dsh-agy-ui 条件接管逻辑，强制全部模型走原生 agent-loop）。

.DESCRIPTION
  本脚本只改本插件自己的 cordis.patch.yml，不删除插件、不直接手改 profile 的任何文件：
    - 保持内置 agent-loop 启用（若存在历史遗留的 agent-loop disabled 块则一并清理）；
    - 将 dsh-agy-ui 置为 disabled: true 且 routingEnabled: false，停用其条件接管逻辑，
      使所有模型（含 Gemini）全部走 DSH 原生 agent-loop。
  改动前会先备份 patch 文件。改完后重启 DSH（或重载 profile）即生效；
  如需再次启用，运行同目录的 enable-agy-runtime.ps1 或 toggle-agy-runtime.cmd 即可。

.PARAMETER Force
  即使已经处于「原版」状态也照样重写。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\restore-original-deepseek.ps1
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

# 判定当前状态：dsh-agy-ui 已 disabled: true 且无 agent-loop 禁用块 = 处于原版状态。
$HasAgentLoopDisable = $Content -match '(?m)^\s*-\s*id:\s*agent-loop\s*$'
$PluginDisabled = $Content -match '(?m)^\s*-\s*id:\s*dsh-agy-ui\s*$[\s\S]{0,400}?^\s*disabled:\s*true\s*$'
$RoutingDisabled = $Content -match '(?m)^\s*routingEnabled:\s*false\s*$'

if (-not $HasAgentLoopDisable -and $PluginDisabled -and $RoutingDisabled -and -not $Force) {
  Write-Host '当前已经是原版状态（全部模型走原生 agent-loop，dsh-agy-ui 条件接管已停用），无需切换。' -ForegroundColor Yellow
  Write-Host "如需强制重写，请加 -Force。补丁文件：$PatchPath"
  exit 0
}

# 备份现有补丁。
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

# 确保 dsh-agy-ui 块标为 disabled: true（不重复插入）。
if ($NewContent -notmatch '(?m)^\s*-\s*id:\s*dsh-agy-ui\s*$[\s\S]{0,400}?^\s*disabled:\s*true\s*$') {
  $NewContent = $NewContent -replace '(?m)^(\s*-\s*id:\s*dsh-agy-ui\s*)$', "`$1`r`n      disabled: true"
}

# 同步将 routingEnabled 置为 false。
if ($NewContent -match '(?m)^(\s*)routingEnabled:\s*(true|false)\s*$') {
  $NewContent = $NewContent -replace '(?m)^(\s*)routingEnabled:\s*(true|false)\s*$', '${1}routingEnabled: false'
} elseif ($NewContent -match '(?m)^(\s*)config:\s*$') {
  $NewContent = $NewContent -replace '(?m)^(\s*)config:\s*$', "`$1config:`r`n`$1  routingEnabled: false"
}

[System.IO.File]::WriteAllText($PatchPath, $NewContent, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ''
Write-Host '已切回原版 DeepSeek：' -ForegroundColor Green
Write-Host '  · 内置 agent-loop 保持启用，强制所有模型（含 Gemini）走 DSH 原生 agent-loop'
Write-Host '  · dsh-agy-ui 已停用（disabled: true / routingEnabled: false），插件文件保留未删除'
Write-Host ''
Write-Host '请重启 DeepSeek Harness（或重载 profile）使改动生效。' -ForegroundColor Cyan
Write-Host '如需再次启用条件路由，请运行：scripts\enable-agy-runtime.ps1 或 scripts\toggle-agy-runtime.cmd'
