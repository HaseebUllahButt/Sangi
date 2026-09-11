import { downloadMediaMessage, getContentType } from '@whiskeysockets/baileys'
import { writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DIRS, LIMITS } from './config.js'
import { requireSocket } from './context.js'
import { extForMimetype } from '../whisper.js'
import { log } from './log.js'

const EXACT_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'application/pdf': 'pdf',
}

export function extensionFor(msg) {
  const mimetype = String(msg?.mimetype || '').toLowerCase()
  if (EXACT_EXTENSIONS[mimetype]) return EXACT_EXTENSIONS[mimetype]
  if (mimetype.startsWith('image/')) return mimetype.slice('image/'.length) || 'jpg'
  if (mimetype.startsWith('video/')) return mimetype.slice('video/'.length) || 'mp4'
  return extForMimetype(mimetype)
}

export function mimeOf(m) {
  const msg = m.message?.[getContentType(m.message)]
  return msg?.mimetype || 'application/octet-stream'
}

export async function saveMedia(m, base) {
  const sock = requireSocket()
  const buffer = await downloadMediaMessage(m, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage })
  if (!buffer) throw new Error('Could not download media')
  await mkdir(DIRS.downloads, { recursive: true })
  const msg = m.message[getContentType(m.message)]
  const file = join(DIRS.downloads, `${base}.${extensionFor(msg)}`)
  await writeFile(file, buffer)
  return file
}

export async function extractDocxText(file) {
  try {
    const mammoth = await import('mammoth')
    const result = await mammoth.extractRawText({ path: file })
    const text = (result.value || '').trim()
    if (!text) return null
    return text.length > LIMITS.maxDocxChars ? `${text.slice(0, LIMITS.maxDocxChars)}\n…` : text
  } catch (err) {
    log('docx extraction failed:', err.message)
    return null
  }
}
