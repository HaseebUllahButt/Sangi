import { LIMITS, TIMING } from './config.js'
import { state, save, newId } from './state.js'
import { sendText } from './wa/send.js'
import { queueMedia } from './wa/outbox.js'
import { realpath, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { socket } from './wa/context.js'
import * as contacts from './wa/contacts.js'
import { digitsOf, normalize, isGroup, userPart } from './wa/jid.js'
import { log } from './log.js'

// Messages to anyone other than the person being answered. Three guards:
//   1. approval: the admin says yes before anything goes out (on by default)
//   2. hard limits per burst, per hour and per person
//   3. a person who gets these messages can say "stop" and the rest is dropped

const sentLog = [] // { to, at }
const queues = new Map() // to -> { cancelled, pending }

export const STOP_WORDS = /^\s*(stop+|!stop|stop now|stop it|bas+|bas karo|rehne do|ruk(o|jao)?|enough|never ?mind|cancel( that)?|chup)\s*[.!]*\s*$/i

function recent(windowMs, to) {
  const since = Date.now() - windowMs
  while (sentLog.length && sentLog[0].at < since - 3_600_000) sentLog.shift()
  return sentLog.filter((e) => e.at >= since && (!to || e.to === to)).length
}

export function room(to) {
  return Math.max(0, Math.min(
    LIMITS.sendPerHour - recent(3_600_000),
    LIMITS.sendPerTargetHour - recent(3_600_000, to),
  ))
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
  const list = texts.map((t) => String(t || '').trim()).filter(Boolean).slice(0, LIMITS.sendBurst)
  const allowed = Math.min(list.length, room(to))
  if (allowed === 0) return { sent: 0, total: list.length, reason: 'the hourly send limit is reached' }
  const q = { cancelled: false }
  queues.set(to, q)
  let sent = 0
  try {
    for (const text of list.slice(0, allowed)) {
      if (q.cancelled) break
      if (sent > 0) await new Promise((r) => setTimeout(r, LIMITS.sendGapMs))
      if (q.cancelled) break
      await sendText(to, text)
      sentLog.push({ to, at: Date.now() })
      sent++
    }
  } finally {
    if (queues.get(to) === q) queues.delete(to)
  }
  const reason = q.cancelled ? 'they said stop' : sent < list.length ? 'the hourly send limit is reached' : ''
  return { sent, total: list.length, reason }
}

export async function deliverFile(to, path) {
  if (room(to) === 0) return { ok: false, reason: 'the hourly send limit is reached' }
  const file = await realpath(path).catch(() => '')
  const info = file && await stat(file).catch(() => null)
  if (!info?.isFile()) return { ok: false, reason: 'the file is no longer available' }
  const result = await queueMedia(to, file, basename(file))
  if (result.ok || result.queued) sentLog.push({ to, at: Date.now() })
  return result
}

// A reply of "stop" from someone we are sending to cancels what is left.
export function stopFrom(chatJid, number) {
  let stopped = false
  for (const [to, q] of queues) {
    const target = userPart(to)
    if (to === chatJid || (number && digitsOf(target) === digitsOf(number))) {
      q.cancelled = true
      stopped = true
    }
  }
  // Also drop routines that would message them again.
  for (const r of state.routines) {
    if (r.active && r.to && !isGroup(r.to) && number && digitsOf(userPart(r.to)) === digitsOf(number) && r.to !== r.chat) {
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
  return `#${item.id} ${item.summary}\n\nReply *yes* to go ahead or *no* to drop it.`
}

const YES = /^\s*(y|yes|yeah|yep|ok|okay|haan|han|ha|ji|sure|send( it)?|go( ahead)?|do it|approve)\s*[.!]*\s*(#?\d+)?\s*$/i
const NO = /^\s*(n|no|nope|nah|nahi|nai|mat|don'?t|cancel|drop( it)?|reject)\s*[.!]*\s*(#?\d+)?\s*$/i

// Returns the decision for a yes/no reply, or null if the text is not one.
export function decision(chat, text) {
  const pending = pendingIn(chat)
  if (!pending.length) return null
  const yes = YES.exec(text)
  const no = yes ? null : NO.exec(text)
  if (!yes && !no) return null
  const wanted = (yes || no)[3]?.replace('#', '')
  const item = wanted ? pending.find((p) => p.id === wanted) : pending.at(-1)
  if (!item) return null
  return { item, approve: Boolean(yes) }
}

export async function settle(item) {
  state.approvals = state.approvals.filter((a) => a.id !== item.id)
  await save()
}

export function logSend(label, result) {
  log('outgoing to', label, `${result.sent}/${result.total}`, result.reason || '')
}
