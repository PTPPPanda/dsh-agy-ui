/**
 * 跨平台 CLI 自动探测工具（零第三方依赖）。
 *
 * 职责边界：
 *   - 按当前操作系统常见安装路径 + `PATH` 自动探测本机 `agy` 与 `codex` 可执行文件；
 *   - 支持用户通过配置项手动覆盖路径；
 *   - 纯文件系统检查，不拉起子进程、不读取任何凭证文件、不抛异常阻断宿主启动。
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { resolveCodexCommand } from './codex-driver.mjs'

/**
 * 在 PATH 目录中查找给定文件名列表中的第一个存在项。
 *
 * @param {string[]} names - 待查找的可执行文件名
 * @returns {string | undefined} 命中的绝对路径
 */
function findOnPath(names) {
  const sep = process.platform === 'win32' ? ';' : ':'
  const pathEntries = String(process.env.PATH ?? '')
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean)
  for (const dir of pathEntries) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * 判断指定命令或绝对路径在当前系统上是否可用（文件存在或位于 PATH）。
 *
 * @param {string | undefined} command - 命令名或绝对路径
 * @returns {boolean} 是否检测到可执行文件
 */
export function isCommandAvailable(command) {
  const raw = typeof command === 'string' ? command.trim() : ''
  if (!raw) return false
  if (isAbsolute(raw) || raw.includes('/') || raw.includes('\\')) {
    return existsSync(raw)
  }
  const names = process.platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(raw)
    ? [raw, `${raw}.exe`, `${raw}.cmd`, `${raw}.bat`]
    : [raw]
  return Boolean(findOnPath(names))
}

/**
 * 解析本机 `agy` 可执行文件路径（跨平台自动探测，允许手动覆盖）。
 *
 * 优先级：
 *   1. 配置中显式提供的 `agyPath`（非空时原样使用）；
 *   2. 常见操作系统安装路径（Windows / macOS / Linux）；
 *   3. `PATH` 环境变量查找；
 *   4. 回退默认命令名（`'agy.exe'` 或 `'agy'`）。
 *
 * @param {string} [configuredPath] - 插件配置中的 agyPath
 * @returns {string} 可执行路径或命令名
 */
export function resolveAgyCommand(configuredPath) {
  const raw = typeof configuredPath === 'string' ? configuredPath.trim() : ''
  if (raw) return raw

  const home = homedir()
  const candidates = []
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming')
    candidates.push(
      join(localAppData, 'agy', 'bin', 'agy.exe'),
      join(home, '.local', 'bin', 'agy.exe'),
      join(home, '.agy', 'bin', 'agy.exe'),
      join(appData, 'npm', 'agy.cmd'),
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      join(home, '.local', 'bin', 'agy'),
      join(home, '.agy', 'bin', 'agy'),
    )
  } else {
    candidates.push(
      join(home, '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/usr/bin/agy',
      join(home, '.agy', 'bin', 'agy'),
    )
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }

  const fromPath = findOnPath(
    process.platform === 'win32'
      ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy']
      : ['agy'],
  )
  if (fromPath) return fromPath

  return process.platform === 'win32' ? 'agy.exe' : 'agy'
}

/**
 * 探测本机 `agy` 与 `codex` CLI 安装状态与解析路径。
 *
 * @param {{agyPath?: string, codexPath?: string}} [options] - 可选覆盖路径
 * @returns {{agy: {installed: boolean, path: string}, codex: {installed: boolean, path: string}}} 探测结果
 */
export function probeCliStatus(options = {}) {
  const agyResolved = resolveAgyCommand(options.agyPath)
  const codexResolved = resolveCodexCommand(options.codexPath)
  return {
    agy: {
      installed: isCommandAvailable(agyResolved),
      path: agyResolved,
    },
    codex: {
      installed: isCommandAvailable(codexResolved),
      path: codexResolved,
    },
  }
}
