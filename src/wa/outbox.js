import { readFile, writeFile, mkdir, unlink, readdir, stat, rename } from 'node:fs/promises'
import { randomBytes, createHash } from 'node:crypto'
import { join } from 'node:path'
import { DIRS, LIMITS, TIMING } from '../config.js'
import { sendMsg, sendText } from './send.js'
import { mimeFor } from './mime.js'
import { log } from '../log.js'
import * as recent from '../recent.js'
import * as songs from '../songs.js'

// Media is written to a durable record before it is sent, so a file is never
// lost to a dropped connection — it is retried until it lands or expires.

async function readStable(path) {
  let previous = -1
  for (let i = 0; i < 20; i++) {
    const info = await stat(path).catch(() => null)
    if (!info) return null
    if (info.size > LIMITS.maxFile) return null
    if (info.size === previous) return readFile(path)
    previous = info.size
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  return null
}

async function trySend(rec) {
  const buffer = await readFile(rec.path).catch(() => null)
  if (!buffer) return false
  const isImage = ['image/jpeg', 'image/png', 'image/webp'].includes(rec.mt)
  // Send the original bytes. Re-encoding every image to PNG (as this used to)
  // inflated JPEGs, dropped GIF animation and cost a sharp pass per send.
  const content = isImage && buffer.length <= LIMITS.maxImage
    ? { image: buffer }
    : { document: buffer, fileName: rec.name, mimetype: rec.mt }
  if (rec.caption) content.caption = rec.caption
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await sendMsg(rec.jid, content, { messageId: rec.messageId })
      log('sent', rec.name, '->', rec.jid)
      recent.sent(rec.jid, rec.caption ? `[Sent the file ${rec.name}: ${rec.caption}]` : `[Sent the file ${rec.name}]`)
      await songs.delivered(rec)
      return true
    } catch (err) {
      log('send attempt', attempt, 'failed for', rec.name, ':', err.message)
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000))
    }
  }
  return false
}

// Records being sent right now. The retry loop skips them, so a slow upload
// is not sent a second time while the first send is still going.
const sending = new Set()

// Returns { ok, queued, reason } so the caller can tell the truth about it.
async function removeRecord(recPath, rec) {
  // Remove record first: a crash between removals may leave an orphaned blob,
  // but must not resend an already delivered message.
  await unlink(recPath).catch(() => {})
  if (rec.snapshot) await unlink(rec.path).catch(() => {})
}

export async function queueMedia(jid, path, name, { expectedHash, caption = '', onQueued } = {}) {
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) return { ok: false, reason: `${name} does not exist` }
  if (info.size > LIMITS.maxFile) return { ok: false, reason: `${name} is too big to send` }
  const bytes = await readStable(path)
  if (!bytes || bytes.length > LIMITS.maxFile) return { ok: false, reason: 'file unavailable or too large' }
  if (expectedHash && createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
    return { ok: false, reason: 'file changed since approval; ask again' }
  }
  await mkdir(DIRS.outbox, { recursive: true, mode: 0o700 })
  const messageId = randomBytes(16).toString('hex').toUpperCase()
  const recPath = join(DIRS.outbox, `out-${messageId}.json`)
  const snapshot = join(DIRS.outbox, `out-${messageId}.bin`)
  const rec = { jid, path: snapshot, source: path, name, caption, mt: mimeFor(name), size: bytes.length, createdAt: Date.now(), messageId, snapshot: true }
  sending.add(recPath)
  try {
    // Copy bytes before queueing; retrying cannot send a changed/deleted file.
    await writeFile(snapshot, bytes, { mode: 0o600, flag: 'wx' })
    await writeFile(recPath + '.tmp', JSON.stringify(rec), { mode: 0o600 })
    await rename(recPath + '.tmp', recPath)
    await onQueued?.(messageId)
    if (await trySend(rec)) {
      await removeRecord(recPath, rec)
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
        if (!rec.messageId || !rec.snapshot || Date.now() - (rec.createdAt || 0) > TIMING.outboxMaxAgeMs) {
          // A file WhatsApp keeps rejecting would retry forever and still never
          // be reported. Give up loudly instead.
          await removeRecord(path, rec)
          log('outbox gave up on:', rec.name)
          await sendText(rec.jid, `Couldn't confirm delivery of ${rec.name}; please request it again if needed.`).catch(() => {})
        } else if (await trySend(rec)) {
          await removeRecord(path, rec)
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
