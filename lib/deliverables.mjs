/**
 * 本地交付文件识别与提取模块：
 * 从 AGY / Codex 回合最终文本中识别真实存在的本地文件引用（`file://` 链接与绝对文件路径），
 * 转换为 DSH 原生 `deliverables/presented` 事件载荷，让外部引擎也能复用 DSH 原生文件预览卡片。
 *
 * 边界说明：本模块仅在本地 DSH Host 侧解析助手回复文本并检查本机文件存在性，
 * 不修改发往任何外部模型/CLI 的请求，不读取文件内容。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 常见可预览/可交付文件扩展名（反引号/纯文本路径匹配用；`file://` 显式链接不限扩展名）。 */
const DELIVERABLE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.ico',
  '.mp4', '.mov', '.webm', '.mkv', '.avi',
  '.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.csv', '.tsv', '.json', '.yaml', '.yml', '.xml', '.toml',
  '.md', '.txt', '.log', '.html', '.htm', '.srt', '.ass', '.vtt',
  '.zip', '.7z', '.tar', '.gz',
])

/** 内部噪声路径片段（避免把系统日志/内部缓存误当交付物）。 */
const IGNORED_PATH_SEGMENTS = [
  '/.git/',
  '/node_modules/',
  '/.system_generated/',
  '/__pycache__/',
]

const DEFAULT_MAX_FILES = 8

/**
 * 把 `file://` URL 转为本机文件路径。
 *
 * @param {string} rawUrl - 原始 `file://` URL
 * @returns {string | null} 本机路径
 */
export function fileUrlToLocalPath(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!/^file:\/\//i.test(trimmed)) return null

  // 去掉行号锚点 (#L10-L20) 与查询参数
  const clean = trimmed.replace(/[?#].*$/, '')
  let rest = clean.replace(/^file:\/\//i, '')

  // 去掉 localhost 主机名
  if (/^localhost\//i.test(rest)) {
    rest = rest.slice('localhost'.length)
  }

  try {
    rest = decodeURIComponent(rest)
  } catch {
    // 含非法百分号编码时保留原串
  }

  // Windows: /F:/foo/bar -> F:\foo\bar
  if (/^\/[a-zA-Z]:[\\/]/.test(rest)) {
    rest = rest.slice(1)
  }
  if (/^[a-zA-Z]:[\\/]/.test(rest)) {
    return rest.replace(/\//g, '\\')
  }
  if (rest.startsWith('/')) {
    return rest
  }
  return null
}

/**
 * 判断路径是否落在内部噪声目录内。
 *
 * @param {string} filePath - 本机文件路径
 * @returns {boolean} 是否忽略
 */
function isIgnoredPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  return IGNORED_PATH_SEGMENTS.some((seg) => normalized.includes(seg))
}

/**
 * 格式化文件大小为易读字符串。
 *
 * @param {number} bytes - 字节数
 * @returns {string} 可读大小
 */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

/**
 * 根据扩展名返回简洁的中文类型标签。
 *
 * @param {string} ext - 小写扩展名
 * @returns {string} 类型说明
 */
function describeExt(ext) {
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'].includes(ext)) return '图片'
  if (['.mp4', '.mov', '.webm', '.mkv', '.avi'].includes(ext)) return '视频'
  if (['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac'].includes(ext)) return '音频'
  if (['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'].includes(ext)) return '文档'
  if (['.json', '.csv', '.tsv', '.yaml', '.yml', '.xml'].includes(ext)) return '数据文件'
  if (['.md', '.txt', '.html', '.htm', '.srt', '.ass'].includes(ext)) return '文本'
  return '本地文件'
}

/**
 * 构造交付卡片的简短描述。
 *
 * @param {string} filePath - 文件路径
 * @param {string} label - 链接文字或提示
 * @param {number} sizeBytes - 文件大小
 * @returns {string} 描述
 */
function buildDescription(filePath, label, sizeBytes) {
  const base = path.basename(filePath)
  const ext = path.extname(filePath).toLowerCase()
  const size = formatBytes(sizeBytes)
  const cleanLabel = typeof label === 'string' ? label.trim() : ''
  if (cleanLabel && cleanLabel !== base && !cleanLabel.includes(filePath) && cleanLabel.length <= 80) {
    return size ? `${cleanLabel} · ${size}` : cleanLabel
  }
  const kind = describeExt(ext)
  return size ? `${kind} · ${size}` : kind
}

/**
 * 从助手回复 Markdown 文本中提取真实存在的本地交付文件列表。
 *
 * @param {string} text - 助手回复全文
 * @param {{maxFiles?: number, statSync?: (p: string) => fs.Stats}} [options] - 可选配置（支持测试注入 statSync）
 * @returns {Array<{path: string, description: string}>} DSH `deliverables/presented` 文件数组
 */
export function extractPresentedFiles(text, options = {}) {
  if (typeof text !== 'string' || text.trim().length === 0) return []
  const maxFiles = typeof options.maxFiles === 'number' && options.maxFiles > 0
    ? options.maxFiles
    : DEFAULT_MAX_FILES
  const statFn = typeof options.statSync === 'function' ? options.statSync : fs.statSync

  /** @type {Array<{path: string, label: string, explicit: boolean}>} */
  const candidates = []

  // 1. Markdown 链接：[label](file:///...)（允许路径含未编码空格）
  const mdFileLinkRe = /\[([^\]]*)\]\((file:\/\/\/[^)\r\n]+)\)/gi
  for (const match of text.matchAll(mdFileLinkRe)) {
    const localPath = fileUrlToLocalPath(match[2])
    if (localPath) {
      candidates.push({ path: localPath, label: match[1] || '', explicit: true })
    }
  }

  // 2. 裸 file:/// URL
  const bareFileUrlRe = /(?<!\()(file:\/\/\/[^\s<>)"'`]+)/gi
  for (const match of text.matchAll(bareFileUrlRe)) {
    const localPath = fileUrlToLocalPath(match[1])
    if (localPath) {
      candidates.push({ path: localPath, label: '', explicit: true })
    }
  }

  // 3. 反引号包裹的 Windows 绝对路径：`F:\...\xxx.png` 或 `F:/.../xxx.png`
  const backtickWinPathRe = /`([a-zA-Z]:[\\/][^`\r\n]+)`/g
  for (const match of text.matchAll(backtickWinPathRe)) {
    const raw = match[1].trim().replace(/[?#].*$/, '')
    const normalized = raw.replace(/\//g, '\\')
    const ext = path.extname(normalized).toLowerCase()
    if (DELIVERABLE_EXTENSIONS.has(ext)) {
      candidates.push({ path: normalized, label: '', explicit: false })
    }
  }

  /** @type {Array<{path: string, description: string}>} */
  const result = []
  const seen = new Set()

  for (const item of candidates) {
    if (result.length >= maxFiles) break
    if (!item.path || isIgnoredPath(item.path)) continue
    const key = process.platform === 'win32'
      ? path.normalize(item.path).toLowerCase()
      : path.normalize(item.path)
    if (seen.has(key)) continue

    let stat
    try {
      stat = statFn(item.path)
    } catch {
      continue
    }
    if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) continue

    seen.add(key)
    result.push({
      path: path.normalize(item.path),
      description: buildDescription(item.path, item.label, stat.size),
    })
  }

  return result
}
