import { downloadMediaMessage, getContentType } from '@whiskeysockets/baileys'
import { writeFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DIRS, LIMITS } from '../config.js'
import { requireSocket } from './context.js'
import { log } from '../log.js'

const EXTENSIONS = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'application/pdf': 'pdf',
  'audio/ogg': 'ogg', 'audio/opus': 'opus', 'application/ogg': 'ogg',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm',
}

export function extensionFor(mimetype, fileName = '') {
  const type = String(mimetype || '').toLowerCase().split(';')[0].trim()
  if (EXTENSIONS[type]) return EXTENSIONS[type]
  const fromName = String(fileName).match(/\.([a-z0-9]{1,8})$/i)?.[1]
  if (fromName) return fromName.toLowerCase()
  if (type.startsWith('image/') || type.startsWith('video/')) return type.split('/')[1] || 'bin'
  return 'bin'
}

// Saves the media of a message (or of a quoted message) and returns its path.
export async function saveMedia(m, folder) {
  const sock = requireSocket()
  const buffer = await downloadMediaMessage(m, 'buffer', {}, { reuploadRequest: sock.updateMediaMessage })
  if (!buffer) throw new Error('could not download media')
  const msg = m.message[getContentType(m.message)] || {}
  const dir = join(DIRS.downloads, folder)
  await mkdir(dir, { recursive: true })
  const safeName = String(msg.fileName || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(-80)
  const base = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const file = join(dir, safeName ? `${base}-${safeName}` : `${base}.${extensionFor(msg.mimetype, msg.fileName)}`)
  await writeFile(file, buffer)
  return file
}

export async function docxText(file) {
  try {
    const mammoth = await import('mammoth')
    const text = ((await mammoth.extractRawText({ path: file })).value || '').trim()
    if (!text) return ''
    return text.length > LIMITS.maxDocxChars ? `${text.slice(0, LIMITS.maxDocxChars)}\n...` : text
  } catch (err) {
    log('docx read failed:', err.message)
    return ''
  }
}

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'

// Voice notes become text with Groq's free Whisper.
export async function transcribe(file, mimetype) {
  const key = process.env.GROQ_API_KEY?.trim()
  if (!key) throw new Error('voice notes need GROQ_API_KEY')
  const buffer = await readFile(file)
  if (buffer.length > 24 * 1024 * 1024) throw new Error('voice note is too long')
  const form = new FormData()
  form.append('model', process.env.WHISPER_MODEL || 'whisper-large-v3')
  // Names the owner uses are heard right only when they are listed here.
  form.append('prompt', process.env.WHISPER_PROMPT || 'Message to a personal assistant.')
  form.append('temperature', '0')
  form.append('file', new Blob([buffer], { type: mimetype || 'audio/ogg' }), `audio.${extensionFor(mimetype)}`)
  const res = await fetch(GROQ_URL, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form })
  if (!res.ok) throw new Error(`transcription failed (${res.status})`)
  return String((await res.json()).text || '').trim()
}
