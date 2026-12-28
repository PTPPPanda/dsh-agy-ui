/**
 * `agy models` 输出解析与模型清单管理。
 *
 * `agy models` 每行输出 `模型ID<TAB>显示名`，例如：
 *   gemini-4-neon-high	Gemini Neon (High)
 *   claude-opus-5-5-low	Claude Opus 5.5 (Low)
 *
 * 该命令由本机 agy 进程自行完成鉴权；本模块只解析它的标准输出。
 */

import { execFile } from 'node:child_process'

/**
 * 解析 `agy models` 的标准输出。
 *
 * @param {string} stdout - 命令标准输出
 * @returns {Array<{id: string, label: string}>} 模型清单
 */
export function parseModels(stdout) {
  const models = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    // 首行是 "Fetching available models..." 之类的进度提示，跳过不含制表符的行。
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const id = line.slice(0, tab).trim()
    const label = line.slice(tab + 1).trim()
    if (!id) continue
    models.push({ id, label: label || id })
  }
  return models
}

/**
 * 调用 `agy models` 并返回解析后的模型清单。
 *
 * @param {object} options - 调用选项
 * @param {string} options.command - `agy` 可执行文件的绝对路径
 * @param {number} [options.timeoutMs] - 超时毫秒数
 * @returns {Promise<Array<{id: string, label: string}>>} 模型清单
 */
export function listModels(options) {
  const timeout = options.timeoutMs ?? 60_000
  return new Promise((resolve, reject) => {
    execFile(
      options.command,
      ['models'],
      { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const reason = error instanceof Error ? error.message : String(error)
          reject(new Error(`agy models failed: ${reason}${stderr ? ` (${stderr.trim()})` : ''}`))
          return
        }
        const models = parseModels(stdout)
        if (models.length === 0) {
          reject(new Error('agy models returned no model entries'))
          return
        }
        resolve(models)
      },
    )
  })
}

/**
 * 从模型 ID 中推断推理档位（low / medium / high / xhigh）。
 *
 * agy 的模型 ID 把档位编码在末尾，这里提取出来供 UI 显示。
 *
 * @param {string} id - 模型 ID
 * @returns {string | undefined} 档位；无法识别时返回 undefined
 */
export function effortOf(id) {
  const match = /(?:^|-)(xhigh|high|medium|low)$/.exec(id)
  return match?.[1]
}
