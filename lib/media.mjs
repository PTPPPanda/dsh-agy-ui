/**
 * 多模态图片/截图解析与双后端（AGY ACP + Codex App Server）载荷构造。
 *
 * 兼容的 DSH `user/message` 图片块格式：
 *   1. DSH 标准附件块：`{ type: 'image', attachment: { attachmentId: 'sha256:...', mediaType, bytes, width, height, name? } }`
 *      —— 优先通过 `ctx.get('attachments').readImage(attachment, signal)` 读取已校验字节；
 *      —— 降级只读本机 `~/.dsh/attachments/v1/objects/<sha256[0..2]>/<sha256>`。
 *   2. 内联 base64 / data URL 块：`{ type: 'image', data, mimeType / mediaType }` 或 `{ type: 'image', url: 'data:...' }`
 *   3. 本地图片路径块：`{ type: 'image', path }`
 *
 * 后端映射（均经本机实测与官方 Schema 确认）：
 *   - AGY ACP (`promptCapabilities.image: true`)：`{ type: 'image', data: '<base64>', mimeType: 'image/png' }`
 *   - Codex App Server (`TurnStartParams.UserInput`)：
 *       * 有字节时：`{ type: 'image', url: 'data:<mimeType>;base64,<base64>' }`（零临时文件残留）
 *       * 仅本地路径时：`{ type: 'localImage', path: '<absPath>' }`
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'

const SHA256_ATTACHMENT_RE = /^sha256:([a-f0-9]{64})$/i
const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/**
 * 解析本机 DSH 附件存储根目录（`~/.dsh/attachments/v1`）。
 *
 * @param {string} [dshHome] - 可选覆盖的 DSH_HOME
 * @returns {string} 附件根目录绝对路径
 */
function resolveAttachmentsRoot(dshHome) {
  const base = typeof dshHome === 'string' && dshHome.trim()
    ? resolve(dshHome.trim())
    : (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()
      ? resolve(process.env.DSH_HOME.trim())
      : join(homedir(), '.dsh'))
  return join(base, 'attachments', 'v1')
}

/**
 * 从路径后缀推断图片 MIME 类型。
 *
 * @param {string} filePath - 文件路径
 * @returns {string} MIME 类型
 */
function inferMimeFromPath(filePath) {
  const ext = extname(String(filePath ?? '')).toLowerCase()
  return EXT_TO_MIME[ext] ?? 'image/png'
}

/**
 * 解析单条图片块为标准化的图片数据对象。
 *
 * @param {any} block - DSH 消息内容块
 * @param {{ctx?: object, dshHome?: string, signal?: AbortSignal}} options - 上下文
 * @returns {Promise<{mediaType: string, base64?: string, url?: string, path?: string, name?: string} | undefined>} 标准化图片对象
 */
async function resolveImageBlock(block, options) {
  if (!block || typeof block !== 'object') return undefined
  const type = String(block.type ?? '').toLowerCase()
  if (type !== 'image' && type !== 'input_image' && type !== 'localimage') return undefined

  // 1. DSH 标准 ImageBlock: { type: 'image', attachment: ImageAttachmentRef }
  const ref = block.attachment
  if (ref && typeof ref === 'object' && typeof ref.attachmentId === 'string') {
    const mediaType = typeof ref.mediaType === 'string' && ref.mediaType ? ref.mediaType : 'image/png'
    let bytes
    let attachmentService
    try {
      attachmentService = options.ctx?.get?.('attachments') ?? options.ctx?.attachments
    } catch {
      attachmentService = undefined
    }
    if (attachmentService && typeof attachmentService.readImage === 'function') {
      try {
        const stored = await attachmentService.readImage(ref, options.signal)
        if (stored?.data) bytes = stored.data
      } catch {
        // 尝试磁盘只读降级。
      }
    }
    if (!bytes) {
      const match = SHA256_ATTACHMENT_RE.exec(ref.attachmentId)
      if (match?.[1]) {
        const sha = match[1].toLowerCase()
        const root = typeof attachmentService?.root === 'string' && attachmentService.root
          ? attachmentService.root
          : resolveAttachmentsRoot(options.dshHome)
        const objPath = join(root, 'objects', sha.slice(0, 2), sha)
        if (existsSync(objPath)) {
          try {
            bytes = await readFile(objPath, { signal: options.signal })
          } catch {
            // 读取失败则忽略该图片。
          }
        }
      }
    }
    if (bytes && bytes.byteLength > 0) {
      return {
        mediaType,
        base64: Buffer.from(bytes).toString('base64'),
        ...(typeof ref.name === 'string' && ref.name ? { name: ref.name } : {}),
      }
    }
    return undefined
  }

  // 2. 内联 base64: { type: 'image', data, mimeType / mediaType }
  if (typeof block.data === 'string' && block.data.trim()) {
    const mediaType = typeof block.mimeType === 'string' && block.mimeType
      ? block.mimeType
      : (typeof block.mediaType === 'string' && block.mediaType ? block.mediaType : 'image/png')
    return {
      mediaType,
      base64: block.data.replace(/\s+/g, ''),
      ...(typeof block.name === 'string' ? { name: block.name } : {}),
    }
  }

  // 3. URL / data URL: { type: 'image', url / image_url }
  const rawUrl = typeof block.url === 'string'
    ? block.url.trim()
    : (typeof block.image_url === 'string' ? block.image_url.trim() : '')
  if (rawUrl) {
    const dataMatch = DATA_URL_RE.exec(rawUrl)
    if (dataMatch) {
      return {
        mediaType: dataMatch[1],
        base64: dataMatch[2].replace(/\s+/g, ''),
      }
    }
    return {
      mediaType: typeof block.mediaType === 'string' ? block.mediaType : 'image/png',
      url: rawUrl,
    }
  }

  // 4. 本地路径: { type: 'image' | 'localImage', path }
  if (typeof block.path === 'string' && block.path.trim()) {
    const filePath = resolve(block.path.trim())
    const mediaType = typeof block.mediaType === 'string' && block.mediaType
      ? block.mediaType
      : inferMimeFromPath(filePath)
    let base64
    if (existsSync(filePath)) {
      try {
        const bytes = await readFile(filePath, { signal: options.signal })
        if (bytes.byteLength > 0) base64 = bytes.toString('base64')
      } catch {
        // 无法读字节时仍可保留路径供 localImage 使用。
      }
    }
    return {
      mediaType,
      path: filePath,
      ...(base64 ? { base64 } : {}),
    }
  }

  return undefined
}

/**
 * 从一批认领到的 DSH `user/message` 中提取纯文本与图片列表。
 *
 * 当 `includeImages === false` 或消息中不包含任何图片块时，跳过所有文件读取，零额外开销。
 *
 * @param {Array<object>} messages - 认领到的用户消息数组
 * @param {{ctx?: object, includeImages?: boolean, dshHome?: string, signal?: AbortSignal}} [options] - 选项
 * @returns {Promise<{text: string, images: Array<{mediaType: string, base64?: string, url?: string, path?: string, name?: string}>}>} 提取结果
 */
export async function extractUserPayload(messages, options = {}) {
  const list = Array.isArray(messages) ? messages : (messages ? [messages] : [])
  const includeImages = options.includeImages !== false
  const textParts = []
  const imageBlocks = []

  for (const message of list) {
    if (!message || typeof message !== 'object') continue
    const content = message.content
    if (Array.isArray(content)) {
      let msgText = ''
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          msgText += block.text
        } else if (includeImages && (block.type === 'image' || block.type === 'input_image' || block.type === 'localImage')) {
          imageBlocks.push(block)
        }
      }
      if (msgText.length > 0) textParts.push(msgText)
    } else if (typeof message.text === 'string' && message.text.length > 0) {
      textParts.push(message.text)
    }
  }

  const text = textParts.join('\n\n')
  if (!includeImages || imageBlocks.length === 0) {
    return { text, images: [] }
  }

  const images = []
  for (const block of imageBlocks) {
    const resolved = await resolveImageBlock(block, options)
    if (resolved) images.push(resolved)
  }
  return { text, images }
}

/**
 * 构造 AGY ACP `session/prompt` 所需的 `prompt` 内容块数组。
 *
 * 无图片时退化为单文本块 `[{ type: 'text', text }]`。
 *
 * @param {string} text - 文本内容（可为空但有图片）
 * @param {Array<{mediaType: string, base64?: string, url?: string, path?: string, name?: string}>} [images] - 图片列表
 * @returns {Array<object>} ACP ContentBlock[]
 */
export function buildAgyPromptBlocks(text, images = []) {
  const blocks = []
  if (typeof text === 'string' && text.length > 0) {
    blocks.push({ type: 'text', text })
  }
  for (const img of images) {
    if (img?.base64) {
      blocks.push({
        type: 'image',
        data: img.base64,
        mimeType: img.mediaType || 'image/png',
      })
    } else if (img?.url) {
      blocks.push({
        type: 'image',
        uri: img.url,
        mimeType: img.mediaType || 'image/png',
      })
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: '' })
  }
  return blocks
}

/**
 * 构造 Codex App Server `turn/start` 所需的 `input` (`UserInput[]`) 数组。
 *
 * 无图片时退化为单文本块 `[{ type: 'text', text }]`。
 *
 * @param {string} text - 文本内容
 * @param {Array<{mediaType: string, base64?: string, url?: string, path?: string, name?: string}>} [images] - 图片列表
 * @returns {Array<object>} Codex UserInput[]
 */
export function buildCodexTurnInput(text, images = []) {
  const input = []
  if (typeof text === 'string' && text.length > 0) {
    input.push({ type: 'text', text })
  }
  for (const img of images) {
    if (img?.base64) {
      input.push({
        type: 'image',
        url: `data:${img.mediaType || 'image/png'};base64,${img.base64}`,
      })
    } else if (img?.path) {
      input.push({
        type: 'localImage',
        path: img.path,
      })
    } else if (img?.url) {
      input.push({
        type: 'image',
        url: img.url,
      })
    }
  }
  if (input.length === 0) {
    input.push({ type: 'text', text: '' })
  }
  return input
}
