@echo off
REM 一键切换 agy 接管 / 原版 DeepSeek。
REM 用法：双击本文件即可在两种状态间切换；也可带参数 restore / enable。

setlocal
set "SCRIPT_DIR=%~dp0"
set "PS_SCRIPT=%SCRIPT_DIR%toggle-agy-runtime.ps1"

if "%~1"=="" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%" -Mode %1
)

echo.
pause
endlocal
