import { mkdir, readdir, readFile, unlink, stat, writeFile, open, readlink } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { textPart } from './brain.js'
import { work } from './work.js'
import { ensureTenant, knownTenants, inside } from './isolation/tenants.js'
import * as access from './access.js'
import { userPart } from './jid.js'
import { LIMITS, DIRS } from './config.js'
import { mimeFor } from './mime.js'
import * as contacts from './contacts.js'
import { failureLine } from './failure.js'
import { record as recordSent } from './sent.js'

async function sendMsg(sock, jid, content, opts) {
  const res = await sock.sendMessage(jid, content, opts)
  if (Array.isArray(res)) {
    for (const r of res) recordSent(r?.key?.id)
  } else if (res?.key?.id) {
    recordSent(res.key.id)
  }
  return res
}

const QUEUE_DIR = DIRS.taskQueue
// Who queued each task file. The activity map only remembers chats seen since
// boot, so a job scheduled for tomorrow would lose its requester across the
// restart in between, and a rejection would have nowhere to be reported. The
// origin is stamped on first sight, while the chat that wrote the file is still
// the most recently active one.
const ORIGIN_FILE = join(DIRS.creds, 'task-origins.json')
let origins = null
export const activity = new Map()

// Task files are unlinked only after their job runs, and a burst of 10 messages
// takes ~13s (paced at ~1.2s each) while the queue is scanned every 10s. Without
// this guard a second scan can pick up the still-lying file and fire the burst
// again — a 10-message task silently becoming 20+.
const inFlight = new Set()

// Repeated/burst sends, for when the user asks to be spammed. Paced on purpose:
// Baileys is an unofficial client, and back-to-back identical sends are the
// pattern that gets a number flagged and banned — which takes the whole bot
// down. Spacing keeps the burst looking like fast typing rather than a flood.
const MAX_BURST = Number(process.env.MAX_BURST || 50)
const MIN_BURST_GAP_MS = Number(process.env.MIN_BURST_GAP_MS || 1200)

function burstMessages(task) {
  if (Array.isArray(task.texts) && task.texts.length) {
    return task.texts.slice(0, MAX_BURST).map((t) => String(t))
  }
  const repeat = Math.min(Math.max(1, Number(task.repeat) || 1), MAX_BURST)
  return Array.from({ length: repeat }, () => String(task.text ?? 'Done.'))
}

async function sendBurst(sock, jid, messages, everySeconds) {
  const gap = Math.max(MIN_BURST_GAP_MS, (Number(everySeconds) || 0) * 1000)
  for (let i = 0; i < messages.length; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, gap + Math.round(Math.random() * 400)))
    try {
      await sendMsg(sock, jid, { text: messages[i] }, {})
    } catch (err) {
      log('burst send failed at', i + 1, 'of', messages.length, ':', err.message)
      break
    }
  }
  log('burst sent', messages.length, 'message(s) ->', jid)
}

let deliverFn = null
let targetResolver = null
let burstGate = null
let privilegedOrigin = null

export function setDeliver(fn) {
  deliverFn = fn
}

export function setTargetResolver(fn) {
  targetResolver = fn
}

// Decides whether a chat may receive a repeated burst rather than one message.
export function setBurstGate(fn) {
  burstGate = fn
}

// Answers "did an admin/owner chat queue this?" for a candidate origin jid.
export function setPrivilegedOrigin(fn) {
  privilegedOrigin = fn
}

export function noteUserMessage(jid) {
  activity.set(jid, Date.now())
}

let schedulerTimer = null

export async function startScheduler(sock) {
  await mkdir(QUEUE_DIR, { recursive: true })
  const tick = async () => {
    await runDueTasks(sock)
  }
  // start() runs again on every reconnect. Without clearing the previous timer
  // each reconnect stacked another 10s loop that scanned the queue forever.
  if (schedulerTimer) clearInterval(schedulerTimer)
  schedulerTimer = setInterval(tick, 10000)
  schedulerTimer.unref?.()
  tick()
}

export function log(...args) {
  console.log(new Date().toISOString(), '[scheduler]', ...args)
}

async function dueAt(task, fp) {
  if (typeof task.at === 'string' && task.at.startsWith('+')) {
    const secs = Number(task.at.slice(1))
    if (!Number.isFinite(secs)) return null
    try {
      const st = await stat(fp)
      return st.mtimeMs + secs * 1000
    } catch {
      return Date.now() + secs * 1000
    }
  }
  const t = Date.parse(task.at)
  return Number.isNaN(t) ? null : t
}

function zonedParts(ms, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  return Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]),
  )
}

function offsetMinutesAt(ms, timezone) {
  const value = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    timeZoneName: 'longOffset',
    hour: '2-digit',
  }).formatToParts(new Date(ms)).find((part) => part.type === 'timeZoneName')?.value || 'GMT'
  if (value === 'GMT') return 0
  const match = /^GMT([+-])(\d{2})(?::?(\d{2}))?$/.exec(value)
  if (!match) throw new Error('cannot parse timezone offset: ' + value)
  const minutes = Number(match[2]) * 60 + Number(match[3] || 0)
  return match[1] === '+' ? minutes : -minutes
}

// Returns the next occurrence of a local wall-clock time, preserving the
// requested timezone across daylight-saving changes and service restarts.
export function nextDailyAt(time, timezone = 'America/Los_Angeles', afterMs = Date.now()) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time || '').trim())
  if (!match) throw new Error('bad dailyAt: ' + time)
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) throw new Error('bad dailyAt: ' + time)

  const start = zonedParts(afterMs, timezone)
  for (let day = 0; day < 3; day++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + day))
    const year = date.getUTCFullYear()
    const month = date.getUTCMonth() + 1
    const dayOfMonth = date.getUTCDate()
    const naive = Date.UTC(year, month - 1, dayOfMonth, hour, minute)
    const offsets = new Set([
      offsetMinutesAt(naive - 86_400_000, timezone),
      offsetMinutesAt(naive, timezone),
      offsetMinutesAt(naive + 86_400_000, timezone),
    ])
    for (const offset of offsets) {
      const candidate = naive - offset * 60_000
      const actual = zonedParts(candidate, timezone)
      if (
        actual.year === year &&
        actual.month === month &&
        actual.day === dayOfMonth &&
        actual.hour === hour &&
        actual.minute === minute &&
        candidate > afterMs + 1000
      ) return candidate
    }
  }
  throw new Error('could not resolve dailyAt ' + time + ' in ' + timezone)
}

async function loadOrigins() {
  if (origins) return origins
  try {
    origins = JSON.parse(await readFile(ORIGIN_FILE, 'utf8'))
  } catch {
    origins = {}
  }
  return origins
}

async function saveOrigins() {
  try {
    await mkdir(dirname(ORIGIN_FILE), { recursive: true })
    await writeFile(ORIGIN_FILE, JSON.stringify(origins || {}, null, 2) + '\n')
  } catch (err) {
    log('could not persist task origins:', err.message)
  }
}

// Stamp the requester onto a task the first time it is seen, and forget the
// stamp once the file is gone. Deliberately not read from the task JSON: the
// model writes that file, so a field it controls is not evidence of who asked.
async function stampOrigin(f, fp) {
  const map = await loadOrigins()
  if (map[f]) return map[f]
  const who = await nearestActiveChat(fp)
  if (!who) return null
  map[f] = who
  await saveOrigins()
  return who
}

async function forgetOrigin(f) {
  const map = await loadOrigins()
  if (!map[f]) return
  delete map[f]
  await saveOrigins()
}

async function resolveOrigin(f, fp) {
  const map = await loadOrigins()
  return map[f] || (await nearestActiveChat(fp))
}

// Which chat was talking when this file appeared.
async function nearestActiveChat(fp) {
  try {
    const st = await stat(fp)
    const mtime = st.mtimeMs
    let best = null
    let bestDiff = Infinity
    for (const [jid, ts] of activity) {
      const diff = Math.abs(ts - mtime)
      if (diff < bestDiff) {
        bestDiff = diff
        best = jid
      }
    }
    return best && bestDiff < 60_000 ? best : null
  } catch {
    return null
  }
}

async function resolveTarget(task, fp) {
  if (task.targetJid && task.targetJid.includes('@')) return task.targetJid
  if (task.target && targetResolver) {
    const digits = String(task.target).replace(/[^0-9]/g, '')
    const lid = targetResolver(digits)
    if (lid) return lid
    return null
  }
  return nearestActiveChat(fp)
}

async function execute(sock, jid, task, source = {}) {
  if ((task.action === 'brain' || task.file) && !source.owner) {
    throw new Error('This older task needs to be re-created in your private workspace before it can run')
  }
  if (task.file && source.owner) {
    const { hostPath, exportFile } = await import('./isolation/tenants.js')
    const tenant = await ensureTenant(source.owner, source.scope)
    const path = await hostPath(tenant, task.file)
    task = { ...task, file: (await exportFile(tenant, { path, name: basename(path) })).path }
  }
  if (task.action === 'brain') {
    const owner = source.owner || contacts.pnFor(source.origin || '') || userPart(source.origin || '')
    if (!/^\d{6,20}$/.test(owner) || !access.isVerified(owner) || access.isForceUnverified(owner)) throw new Error('Scheduled work has no active verified requester')
    const scope = source.scope || source.origin || jid
    const backend = await ensureTenant(owner, scope)
    const role = access.isAdmin(owner) ? 'admin' : access.isOwner(owner) ? 'owner' : 'verified'
    await work.start({ owner, scope, tenant: backend.id, kind: 'other', request: {
      backend, jid, prompt: task.text || '(your scheduled task)',
      parts: [textPart(`[Access role: ${role} | number: ${owner}]`), textPart(`[Scheduled work requested in ${scope}. Do not infer additional authority or use other users' data.]`), textPart(task.text || '(your scheduled task)')],
    } })
  } else if (task.file) {
    try {
      const st = await stat(task.file)
      if (st.size > LIMITS.maxFile) throw new Error('file too large')
      const buf = await readFile(task.file)
      const fileName = basename(task.file)
      const mt = mimeFor(fileName)
      const content = mt.startsWith('image/')
        ? { image: buf, caption: task.text || fileName }
        : {
            document: buf,
            fileName,
            mimetype: mt,
            ...(task.text ? { caption: task.text } : {}),
          }
      let sent = false
      for (let i = 1; i <= 3 && !sent; i++) {
        try {
          await sendMsg(sock, jid, content)
          sent = true
        } catch (err) {
          log('file send attempt', i, 'failed:', err.message)
          await new Promise((r) => setTimeout(r, i * 2000))
        }
      }
      if (!sent) throw new Error('send failed after 3 attempts')
      log('file sent:', fileName)
    } catch (err) {
      log('file send failed:', err.message)
      await sendMsg(sock, jid, { text: `The scheduled attachment could not be sent.` }, {})
    }
  } else {
    const messages = burstMessages(task)
    if (messages.length > 1) {
      // A burst reaches a real person repeatedly, so it is limited to chats the
      // owner already has a relationship with: their own chats, approved groups,
      // and known contacts. Anything else still gets the message, just once.
      if (burstGate && !burstGate(jid)) {
        log('burst not allowed for', jid, '- sending a single message instead')
        await sendMsg(sock, jid, { text: messages[0] }, {})
      } else {
        await sendBurst(sock, jid, messages, task.everySeconds)
      }
    } else {
      await sendMsg(sock, jid, { text: messages[0] }, {})
    }
  }
}

function describeTarget(task, jid) {
  const digits = String(task.target || '').replace(/[^0-9]/g, '')
  return digits || String(jid || '').split('@')[0] || 'that chat'
}

async function reportFailure(sock, origin, err) {
  if (!origin) return
  const why = String(err?.message || 'unknown reason').slice(0, 300)
  try {
    await sendMsg(sock, origin, { text: `Scheduled job didn't go through: ${why}.` }, {})
  } catch (e) {
    log('could not report failure to', origin, '-', e.message)
  }
}

async function runDueTasks(sock) {
  await runQueue(sock, QUEUE_DIR)
  for (const tenant of await knownTenants()) {
    await runQueue(sock, join(tenant.root, 'task-queue'), tenant)
  }
}

async function runQueue(sock, queueDir, tenant = null) {
  let files
  try {
    files = await readdir(queueDir)
  } catch (err) {
    log('queue read failed:', err.message)
    return
  }
  const now = Date.now()
  for (const f of files) {
    if (!f.startsWith('task-') || !f.endsWith('.json')) continue
    const fp = join(queueDir, f)
    if (inFlight.has(fp)) continue
    let origin = null
    try {
      // Stamped on every sweep, including sweeps where the task is not yet due,
      // so a job scheduled for tomorrow still knows who asked for it.
      origin = tenant?.chatId || await stampOrigin(f, fp)
      let text
      if (tenant) {
        const input = await open(fp, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          if (!inside(queueDir, await readlink(`/proc/self/fd/${input.fd}`)) || !(await input.stat()).isFile() || (await input.stat()).size > 64_000) throw new Error('Invalid private task file')
          text = await input.readFile('utf8')
        } finally { await input.close() }
      } else text = await readFile(fp, 'utf8')
      const task = JSON.parse(text)
      if (tenant && (!access.isVerified(tenant.owner) || access.isForceUnverified(tenant.owner))) throw new Error('The task requester no longer has active access')
      const at = await dueAt(task, fp)
      if (at === null) throw new Error('bad "at": ' + task.at)
      if (at > now + 5000) continue
      if (!origin) origin = await resolveOrigin(f, fp)
      const jid = (task.target || task.targetJid) ? await resolveTarget(task, fp) : tenant?.chatId || await resolveTarget(task, fp)
      if (!jid) throw new Error('cannot resolve target chat')
      // A task may only aim at a chat the bot already trusts: the requester's
      // own chat, an active group, or a known contact. This stops a guest's
      // session from DMing arbitrary numbers through the queue. An admin or
      // owner naming a number in their own chat is an explicit instruction, so
      // their tasks reach it; the burst cap in execute() still applies.
      if ((task.target || task.targetJid) && burstGate && !burstGate(jid)) {
        const trusted = privilegedOrigin && origin ? privilegedOrigin(origin) : false
        if (!trusted) throw new Error(`${describeTarget(task, jid)} is not in your contacts, so I did not message them`)
      }
      inFlight.add(fp)
      try {
        await execute(sock, jid, task, { owner: tenant?.owner, scope: tenant?.chatId, origin })
        log('ran task', task.id || f, '->', jid, task.action)
        if (task.dailyAt) {
          task.at = new Date(nextDailyAt(task.dailyAt, task.timezone || 'America/Los_Angeles')).toISOString()
          await writeFile(fp, JSON.stringify(task) + '\n')
          log('rescheduled task', task.id || f, 'for', task.at)
        } else {
          await unlink(fp).catch(() => {})
          if (!tenant) await forgetOrigin(f)
        }
      } finally {
        inFlight.delete(fp)
      }
    } catch (err) {
      log('task failed:', f, err.message)
      // The chat that queued this was told the job was set. Staying quiet here
      // is what turned a rejected task into a silent no-op the user only found
      // out about when the message never arrived.
      await reportFailure(sock, origin || (!tenant && await resolveOrigin(f, fp)), err)
      await unlink(fp).catch(() => {})
      if (!tenant) await forgetOrigin(f)
    }
  }
}
