import { LIMITS, TIMING } from './config.js'
import { state, save, newId } from './state.js'
import { chunk, sendMsg } from './wa/send.js'
import { queueMedia } from './wa/outbox.js'
import { realpath, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { socket } from './wa/context.js'
import * as contacts from './wa/contacts.js'
import { digitsOf, normalize, isGroup } from './wa/jid.js'
import { log } from './log.js'

// Messages to anyone other than the person being answered. Three guards:
//   1. approval: the admin says yes before anything goes out (on by default)
//   2. hard limits per burst, per hour and per person
//   3. a person who gets these messages can say "stop" and the rest is dropped

const queues = new Map() // canonical recipient -> { cancelled, to }
const targetKey = (to) => contacts.numberOf(to) || normalize(to)

export const STOP_WORDS = /^\s*(stop+|!stop|stop now|stop it|bas+|bas karo|rehne do|ruk(o|jao)?|enough|never ?mind|cancel( that)?|chup)\s*[.!]*\s*$/i

function recent(to) {
  const since = Date.now() - 3_600_000
  state.sendReservations = (state.sendReservations || []).filter((entry) => entry.at >= since)
  return state.sendReservations.filter((entry) => !to || entry.to === to).length
}

export function room(to) {
  to = targetKey(to)
  return Math.max(0, Math.min(
    LIMITS.sendPerHour - recent(),
    LIMITS.sendPerTargetHour - recent(to),
  ))
}

// Claim capacity synchronously before awaiting persistence or network I/O.
// A failed/uncertain send still consumes its reservation for this hour.
async function reserve(to) {
  if (!room(to)) return false
  state.sendReservations.push({ to: targetKey(to), at: Date.now() })
  await save()
  return true
}

let groupCache = { at: 0, list: [] }
async function groups() {
  if (Date.now() - groupCache.at < 5 * 60_000) return groupCache.list
  const all = await socket()?.groupFetchAllParticipating().catch(() => ({})) || {}
  groupCache = { at: Date.now(), list: Object.values(all).map((g) => ({ jid: g.id, name: g.subject || '' })) }
  return groupCache.list
}

// "923001234567", "+92 300 1234567", "Ali", or a group name -> { jid, label }.
export async function resolveTarget(to) {
  const raw = String(to || '').trim()
  if (!raw) throw new Error('say who to send it to')
  if (raw.endsWith('@g.us') || raw.endsWith('@s.whatsapp.net') || raw.endsWith('@lid')) {
    return { jid: normalize(raw), label: raw }
  }
  const digits = digitsOf(raw)
  if (digits.length >= 8 && digits.length >= raw.replace(/[\s+()-]/g, '').length - 1) {
    // Local Pakistani format 03xx -> 923xx.
    const full = digits.startsWith('03') && digits.length === 11 ? `92${digits.slice(1)}` : digits
    const name = contacts.nameOf(full)
    return { jid: `${full}@s.whatsapp.net`, label: name ? `${name} (+${full})` : `+${full}` }
  }
  const people = contacts.search(raw)
  const lower = raw.toLowerCase()
  const exact = people.filter((p) => p.name.toLowerCase() === lower)
  const pick = exact.length === 1 ? exact : people
  const groupHits = (await groups()).filter((g) => g.name.toLowerCase().includes(lower))
  if (pick.length === 1 && groupHits.length === 0) {
    return { jid: `${pick[0].number}@s.whatsapp.net`, label: `${pick[0].name} (+${pick[0].number})` }
  }
  if (groupHits.length === 1 && pick.length === 0) return { jid: groupHits[0].jid, label: `group ${groupHits[0].name}` }
  const options = [...pick.map((p) => `${p.name} +${p.number}`), ...groupHits.map((g) => `group ${g.name}`)]
  if (options.length) throw new Error(`"${raw}" matches more than one chat: ${options.slice(0, 6).join('; ')}. Ask which one, or use the number.`)
  throw new Error(`no contact or group called "${raw}" is known. Ask for the number.`)
}

// Sends texts to one chat, paced, inside the limits. Resolves when done.
export async function deliver(to, texts) {
  const list = texts.flatMap((t) => chunk(String(t || '').trim())).filter(Boolean)
  if (list.length > LIMITS.sendBurst) return { sent: 0, total: list.length, reason: 'the per-request send limit is reached' }
  const key = targetKey(to)
  if (queues.has(key)) return { sent: 0, total: list.length, reason: 'another send to this recipient is in progress' }
  const q = { cancelled: false, to }
  queues.set(key, q)
  let sent = 0
  let reason = ''
  try {
    for (const text of list) {
      if (q.cancelled) break
      if (sent > 0) await new Promise((r) => setTimeout(r, LIMITS.sendGapMs))
      if (q.cancelled) break
      if (!await reserve(to)) { reason = 'the hourly send limit is reached'; break }
      if (q.cancelled) break
      try {
        await sendMsg(to, { text })
        sent++
      } catch {
        reason = 'delivery could not be confirmed; not retried'
        break
      }
    }
  } finally {
    if (queues.get(key) === q) queues.delete(key)
  }
  return { sent, total: list.length, reason: q.cancelled ? 'they said stop' : reason }
}

export async function deliverFile(to, path, expectedHash) {
  const file = await realpath(path).catch(() => '')
  const info = file && await stat(file).catch(() => null)
  if (!info?.isFile()) return { ok: false, reason: 'the file is no longer available' }
  if (!await reserve(to)) return { ok: false, reason: 'the hourly send limit is reached' }
  return queueMedia(to, file, basename(file), { expectedHash })
}

// A reply of "stop" from someone we are sending to cancels what is left.
export function stopFrom(chatJid, number) {
  const matches = (to) => to === chatJid || (number && !isGroup(to) && targetKey(to) === digitsOf(number))
  let stopped = false
  for (const [, q] of queues) {
    if (matches(q.to)) {
      q.cancelled = true
      stopped = true
    }
  }
  // Drop pending approvals as well as routines directed to this recipient.
  const before = state.approvals.length
  state.approvals = state.approvals.filter((a) => !matches(a.payload?.to))
  if (state.approvals.length !== before) stopped = true
  // Also drop routines that would message them again.
  for (const r of state.routines) {
    if (r.active && r.to && matches(r.to) && r.to !== r.chat) {
      r.active = false
      r.pausedReason = 'they said stop'
      stopped = true
    }
  }
  if (stopped) save().catch(() => {})
  return stopped
}

// ---- approvals --------------------------------------------------------------

export function pendingIn(chat) {
  const now = Date.now()
  state.approvals = state.approvals.filter((a) => now - a.at < TIMING.approvalTtlMs)
  return state.approvals.filter((a) => a.chat === chat)
}

export async function ask(chat, kind, payload, summary) {
  const item = { id: newId(), chat, kind, payload, summary, at: Date.now() }
  state.approvals.push(item)
  await save()
  return item
}

export function card(item) {
  return `#${item.id} ${item.summary}\n\nReply *yes #${item.id}* to go ahead or *no #${item.id}* to drop it. (Reply *yes* or *no* if there is only one open approval.)`
}

const YES = /^\s*(?:y|yes|yeah|yep|ok|okay|haan|han|ha|ji|sure|send(?: it)?|go(?: ahead)?|do it|approve)\s*[.!]*\s*(#?\d+)?\s*$/i
const NO = /^\s*(?:n|no|nope|nah|nahi|nai|mat|don'?t|cancel|drop(?: it)?|reject)\s*[.!]*\s*(#?\d+)?\s*$/i

export function parseDecision(text) {
  const yes = YES.exec(text)
  const no = yes ? null : NO.exec(text)
  const match = yes || no
  return match ? { id: match[1]?.replace('#', ''), approve: Boolean(yes) } : null
}

export function decision(chat, text) {
  const parsed = parseDecision(text)
  if (!parsed) return null
  const pending = pendingIn(chat)
  const item = parsed.id ? pending.find((p) => p.id === parsed.id) : pending.length === 1 ? pending[0] : null
  return item ? { item, approve: parsed.approve } : null
}

export async function settle(item) {
  // Atomic in this process: consume before yielding or sending anything.
  if (!pendingIn(item.chat).some((a) => a.id === item.id)) return false
  state.approvals = state.approvals.filter((a) => a.id !== item.id)
  await save()
  return true
}

export function logSend(label, result) {
  log('outgoing to', label, `${result.sent}/${result.total}`, result.reason || '')
}
