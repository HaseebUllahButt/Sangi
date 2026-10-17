import { readFile } from 'node:fs/promises'
import { basename, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
const MAX_BYTES = 24 * 1024 * 1024
const __dirname = dirname(dirname(fileURLToPath(import.meta.url)))

async function getGroqKey() {
  if (process.env.GROQ_API_KEY?.trim()) return process.env.GROQ_API_KEY.trim()
  try {
    const f = (await readFile(join(__dirname, 'creds', 'groq-key.txt'), 'utf8')).trim()
    if (f) return f.split(/\s+/).join('')
  } catch {}
  try {
    const env = await readFile(join(__dirname, '.env'), 'utf8')
    const m = env.match(/^\s*GROQ_API_KEY\s*=\s*(.+)\s*$/m)
    if (m) return m[1].trim().replace(/^["']|["']$/g, '').split(/\s+/).join('')
  } catch {}
  return null
}

export function extForMimetype(mimetype = '') {
  const map = {
    'audio/ogg': 'ogg', 'audio/opus': 'opus', 'application/ogg': 'ogg',
    'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
    'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
    'audio/wav': 'wav', 'audio/x-wav': 'wav',
    'audio/webm': 'webm', 'video/webm': 'webm',
  }
  for (const [k, v] of Object.entries(map)) if (mimetype.startsWith(k)) return v
  return 'm4a'
}

export async function transcribe(audioPath, mimetype) {
  const key = await getGroqKey()
  if (!key) throw new Error('GROQ_API_KEY is not set — voice notes need it')
  const buffer = await readFile(audioPath)
  if (buffer.length > MAX_BYTES) throw new Error('Audio file too large for Groq free tier')

  const form = new FormData()
  form.append('model', 'whisper-large-v3')
  const ext = extForMimetype(mimetype)
  form.append('file', new Blob([buffer], { type: mimetype || 'audio/mpeg' }), `audio.${ext}`)

  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`Groq transcription failed (${res.status}): ${body.slice(0, 300)}`)
  }
  const json = await res.json()
  return json.text
}
