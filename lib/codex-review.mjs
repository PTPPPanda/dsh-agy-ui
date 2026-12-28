/**
 * 官方 `codex review` 非交互式代码审查执行器。
 *
 * 特性：
 *   - 仅调用本机官方 `@openai/codex` CLI (`codex review --uncommitted`)，不接触任何凭证文件；
 *   - 内置按工作区目录粒度的并发防重入锁；
 *   - 先用轻量 `git` 检查确认是否为 git 仓库以及是否存在未提交改动，给出友好提示；
 *   - 合理超时保护与子进程树彻底清理（Windows 下 cmd 包装器走 taskkill `/T /F`）。
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { resolveCodexCommand } from './codex-driver.mjs'

/** 默认代码审查超时时间（3 分钟）。 */
const DEFAULT_REVIEW_TIMEOUT_MS = 180_000
/** 单次输出最大保留字符数，避免超大 diff 撑爆前端内存。 */
const MAX_OUTPUT_CHARS = 120_000

/** @type {Map<string, Promise<object>>} */
const inflightReviews = new Map()

/**
 * 运行短生命周期 git 命令。
 *
 * @param {string[]} args - git 参数
 * @param {string} cwd - 工作目录
 * @returns {Promise<{ok: boolean, stdout: string, stderr: string, code: number | null}>} 执行结果
 */
function runGit(args, cwd) {
  return new Promise((resolvePromise) => {
    execFile('git', args, {
      cwd,
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      resolvePromise({
        ok: !error,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
      })
    })
  })
}

/**
 * 清理 ANSI 转义序列并规整换行。
 *
 * @param {string} raw - 原始文本
 * @returns {string} 干净文本
 */
function stripAnsi(raw) {
  return String(raw ?? '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .trim()
}

/**
 * 为 `codex review` 构造跨平台 spawn 规格。
 *
 * @param {string} command - codex 可执行路径
 * @param {string[]} args - CLI 参数
 * @returns {{file: string, args: string[], isCmdWrapper: boolean}} 规格
 */
function buildReviewSpawnSpec(command, args) {
  const ext = extname(command).toLowerCase()
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', command, ...args],
      isCmdWrapper: true,
    }
  }
  return {
    file: command,
    args,
    isCmdWrapper: false,
  }
}

/**
 * 终止子进程（Windows cmd 包装器连同子进程树一起释放）。
 *
 * @param {import('node:child_process').ChildProcess} child - 子进程
 * @param {boolean} isCmdWrapper - 是否通过 cmd.exe 包装
 */
function terminateChild(child, isCmdWrapper) {
  if (!child || child.killed) return
  if (isCmdWrapper && process.platform === 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {})
    return
  }
  try {
    child.kill()
  } catch {
    // 忽略已退出进程。
  }
}

/**
 * 在指定目录执行非交互式 `codex review`。
 *
 * @param {object} options - 选项
 * @param {string} options.cwd - 待审查的工作区目录
 * @param {string} [options.command] - `codex` 可执行路径（留空自动解析）
 * @param {string} [options.model] - 显式指定 Codex 审查模型（避免旧 config.toml 中不兼容 ChatGPT 订阅的模型报错）
 * @param {boolean} [options.ultrafast] - 是否启用 `ultrafast_mode` + `service-tier fast`
 * @param {number} [options.timeoutMs] - 超时毫秒数（默认 180 秒）
 * @returns {Promise<{status: 'ok' | 'not-git' | 'no-changes' | 'busy' | 'error', cwd: string, summary: string, report: string, changedFiles: string[], durationMs: number, ultrafast: boolean}>} 结构化审查结果
 */
export async function runCodexReview(options = {}) {
  const cwd = resolve(typeof options.cwd === 'string' && options.cwd.trim() ? options.cwd.trim() : process.cwd())
  const ultrafast = Boolean(options.ultrafast)
  const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : 'gpt-6.3-astra'
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs >= 5000
    ? options.timeoutMs
    : DEFAULT_REVIEW_TIMEOUT_MS

  if (!existsSync(cwd)) {
    return {
      status: 'error',
      cwd,
      summary: `目标目录不存在：${cwd}`,
      report: '',
      changedFiles: [],
      durationMs: 0,
      ultrafast,
    }
  }

  const lockKey = process.platform === 'win32' ? cwd.toLowerCase() : cwd
  if (inflightReviews.has(lockKey)) {
    return {
      status: 'busy',
      cwd,
      summary: '该工作区已有正在执行的 Codex 代码审查，请等待本次完成。',
      report: '',
      changedFiles: [],
      durationMs: 0,
      ultrafast,
    }
  }

  const task = executeReview({ cwd, command: options.command, model, ultrafast, timeoutMs })
  inflightReviews.set(lockKey, task)
  try {
    return await task
  } finally {
    if (inflightReviews.get(lockKey) === task) {
      inflightReviews.delete(lockKey)
    }
  }
}

/**
 * 实际执行 git 检查与 `codex review --uncommitted`。
 *
 * @param {{cwd: string, command?: string, ultrafast: boolean, timeoutMs: number}} params - 参数
 * @returns {Promise<object>} 结构化结果
 */
async function executeReview({ cwd, command, model, ultrafast, timeoutMs }) {
  const startedAt = Date.now()

  // 1. 校验是否为 Git 仓库
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], cwd)
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return {
      status: 'not-git',
      cwd,
      summary: '当前目录不是 Git 仓库，无法执行 Codex 代码审查。',
      report: '',
      changedFiles: [],
      durationMs: Date.now() - startedAt,
      ultrafast,
    }
  }

  // 2. 检查是否有未提交改动（含 staged / unstaged / untracked）
  const gitStatus = await runGit(['status', '--porcelain'], cwd)
  const changedLines = gitStatus.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)

  if (changedLines.length === 0) {
    return {
      status: 'no-changes',
      cwd,
      summary: '当前工作区没有未提交的 Git 改动，无需审查。',
      report: '',
      changedFiles: [],
      durationMs: Date.now() - startedAt,
      ultrafast,
    }
  }

  const changedFiles = changedLines.map((line) => line.slice(3).trim()).filter(Boolean)

  // 3. 调用官方 `codex review --uncommitted`
  const bin = resolveCodexCommand(command)
  const args = [
    'review',
    '--uncommitted',
    '-c',
    'model_provider=openai',
    ...(model ? ['-c', `model=${model}`] : []),
  ]
  if (ultrafast) {
    args.push('--enable', 'ultrafast_mode', '--service-tier', 'fast')
  }

  const spec = buildReviewSpawnSpec(bin, args)
  const result = await new Promise((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const child = spawn(spec.file, spec.args, {
      cwd,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const appendChunk = (target, chunk) => {
      const next = target + chunk.toString('utf8')
      return next.length > MAX_OUTPUT_CHARS ? next.slice(-MAX_OUTPUT_CHARS) : next
    }

    child.stdout?.on('data', (chunk) => {
      stdout = appendChunk(stdout, chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = appendChunk(stderr, chunk)
    })

    const timer = setTimeout(() => {
      timedOut = true
      terminateChild(child, spec.isCmdWrapper)
    }, timeoutMs)
    timer.unref?.()

    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(payload)
    }

    child.on('error', (error) => {
      finish({ ok: false, code: -1, timedOut: false, stdout, stderr: error.message })
    })
    child.on('close', (code) => {
      finish({ ok: code === 0 && !timedOut, code, timedOut, stdout, stderr })
    })
  })

  const durationMs = Date.now() - startedAt
  const cleanOut = stripAnsi(result.stdout)
  const cleanErr = stripAnsi(result.stderr)

  if (result.timedOut) {
    return {
      status: 'error',
      cwd,
      summary: `Codex 代码审查超时（超过 ${Math.round(timeoutMs / 1000)} 秒），已自动终止子进程。`,
      report: cleanOut || cleanErr,
      changedFiles,
      durationMs,
      ultrafast,
    }
  }

  // `codex review` 正常输出可能在 stdout 或 stderr（部分版本把总结打到 stdout，进度打到 stderr）
  const report = cleanOut || cleanErr
  if (!result.ok && !cleanOut) {
    return {
      status: 'error',
      cwd,
      summary: `Codex 代码审查失败（退出码 ${result.code ?? 'unknown'}）`,
      report: cleanErr || '未收到审查输出',
      changedFiles,
      durationMs,
      ultrafast,
    }
  }

  return {
    status: 'ok',
    cwd,
    summary: `审查完成（共检查 ${changedFiles.length} 个变更文件，用时 ${(durationMs / 1000).toFixed(1)}s）`,
    report: report || '审查完成，未发现明显问题。',
    changedFiles,
    durationMs,
    ultrafast,
  }
}
