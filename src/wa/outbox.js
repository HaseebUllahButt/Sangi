import { readFile, writeFile, mkdir, unlink, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DIRS, LIMITS, TIMING } from '../config.js'
import { sendMsg, sendText } from './send.js'
import { mimeFor } from './mime.js'
import { log } from '../log.js'

// Media is written to a durable record before it is sent, so a file is never
// lost to a dropped connection — it is retried until it lands or expires.

async function readStable(path) {
  let previous = -1
  for (let i = 0; i < 20; i++) {
    const info = await stat(path).catch(() => null)
    if (!info) return null
    if (info.size > 0 && info.size === previous) break
    previous = info.size
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return readFile(path)
}

async function trySend(rec) {
  const buffer = await readStable(rec.path)
  if (!buffer) return false
  const isImage = rec.mt.startsWith('image/')
  // Send the original bytes. Re-encoding every image to PNG (as this used to)
  // inflated JPEGs, dropped GIF animation and cost a sharp pass per send.
  let content = isImage && buffer.length <= LIMITS.maxImage
    ? { image: buffer }
    : { document: buffer, fileName: rec.name, mimetype: rec.mt }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await sendMsg(rec.jid, content)
      log('sent', rec.name, '->', rec.jid)
      return true
    } catch (err) {
      log('send attempt', attempt, 'failed for', rec.name, ':', err.message)
      if (isImage && content.image && attempt === 1) {
        // Some image formats WhatsApp refuses. Re-encode to PNG once, then fall
        // back to a plain document so the file still arrives.
        try {
          const sharp = (await import('sharp')).default
          const png = await sharp(buffer).png().toBuffer()
          content = png.length <= LIMITS.maxImage
            ? { image: png }
            : { document: png, fileName: rec.name, mimetype: 'image/png' }
        } catch (e) {
          log('image re-encode failed for', rec.name, ':', e.message)
          content = { document: buffer, fileName: rec.name, mimetype: rec.mt }
        }
        continue
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000))
    }
  }
  return false
}

// Records being sent right now. The retry loop skips them, so a slow upload
// is not sent a second time while the first send is still going.
const sending = new Set()

// Returns { ok, queued, reason } so the caller can tell the truth about it.
export async function queueMedia(jid, path, name) {
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) return { ok: false, reason: `${name} does not exist` }
  if (info.size > LIMITS.maxFile) {
    return { ok: false, reason: `${name} is too big to send (${Math.round(info.size / 1024 / 1024)} MB)` }
  }
  await mkdir(DIRS.outbox, { recursive: true })
  const rec = { jid, path, name, mt: mimeFor(name), size: info.size, createdAt: Date.now() }
  const recPath = join(DIRS.outbox, `out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`)
  sending.add(recPath)
  try {
    await writeFile(recPath, JSON.stringify(rec))
    if (await trySend(rec)) {
      await unlink(recPath).catch(() => {})
      return { ok: true }
    }
  } finally {
    sending.delete(recPath)
  }
  return { ok: false, queued: true, reason: `${name} did not go through yet; it will retry for a few hours` }
}

let flushing = false

export async function flush() {
  if (flushing) return
  flushing = true
  try {
    let files
    try {
      files = await readdir(DIRS.outbox)
    } catch {
      return
    }
    for (const name of files) {
      if (!name.endsWith('.json')) continue
      const path = join(DIRS.outbox, name)
      if (sending.has(path)) continue
      try {
        const rec = JSON.parse(await readFile(path, 'utf8'))
        if (await trySend(rec)) {
          await unlink(path).catch(() => {})
        } else if (Date.now() - (rec.createdAt || 0) > TIMING.outboxMaxAgeMs) {
          // A file WhatsApp keeps rejecting would retry forever and still never
          // be reported. Give up loudly instead.
          await unlink(path).catch(() => {})
          log('outbox gave up on:', rec.name)
          await sendText(rec.jid, `Couldn't send ${rec.name}, gave up after repeated attempts.`).catch(() => {})
        }
      } catch (err) {
        log('outbox flush failed:', name, err.message)
      }
    }
  } finally {
    flushing = false
  }
}

export function startRetryLoop() {
  const timer = setInterval(() => {
    flush().catch((err) => log('outbox flush error:', err.message))
  }, TIMING.outboxRetryMs)
  timer.unref()
  return timer
}
