import { readFile, stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { LIMITS } from './config.js'
import { mimeFor } from './wa/mime.js'

// Turns saved WhatsApp files into Helm attachments, plus notes about files that
// cannot go along.

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
const jpegSignature = Buffer.from('ffd8ff', 'hex')

export async function attachmentsFor(files) {
  const out = []
  let total = 0
  const notes = []
  for (const f of files) {
    const info = await stat(f.path).catch(() => null)
    if (!info) {
      notes.push(`[File no longer available: ${basename(f.path)}]`)
      continue
    }
    let mime = f.mime || mimeFor(f.path)
    if (total + info.size > LIMITS.maxAttachBytes || (mime.startsWith('image/') && info.size > 8 * 1024 * 1024)) {
      notes.push(`[A file is too big to attach; it is saved on the bot's machine at ${f.path}]`)
      continue
    }
    total += info.size
    const bytes = await readFile(f.path)
    let filename = basename(f.path)
    // WhatsApp can label a PNG as JPEG. Helm checks the bytes against the
    // declared type, so correct both fields while keeping the original bytes.
    if (mime.startsWith('image/')) {
      const actualMime = bytes.subarray(0, 8).equals(pngSignature) ? 'image/png'
        : bytes.subarray(0, 3).equals(jpegSignature) ? 'image/jpeg' : mime
      if (actualMime !== mime || mimeFor(filename) !== actualMime) {
        const ext = actualMime === 'image/png' ? '.png' : actualMime === 'image/jpeg' ? '.jpg' : ''
        if (ext) filename = basename(filename, extname(filename)) + ext
        mime = actualMime
      }
    }
    out.push({ mime, filename, name: filename, data: bytes.toString('base64') })
  }
  return { attachments: out, notes }
}
