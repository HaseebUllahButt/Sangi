import { serialize, deserialize } from 'node:v8'
import { state, save } from './state.js'
import { TIMING } from './config.js'
import { log } from './log.js'

// Owner messages that no agent has yet. Each one is on disk before the bot acts,
// so a restart can pick it up. A message leaves the journal when an agent has
// it, when the owner has the answer, or when the owner stops it.

const DAY = 24 * 60 * 60_000
export const keyOf = msg => `${msg.chat}:${msg.id}`

// WhatsApp can deliver a message again after a restart. Returns false then.
export async function claim(msg) {
  if (!msg.id) return false
  const now = Date.now()
  const recent = Object.entries(state.received || {}).filter(([, at]) => now - at < DAY)
  const key = keyOf(msg)
  if (recent.some(([seen]) => seen === key)) return false
  state.received = Object.fromEntries([...recent, [key, now]].slice(-3000))
  state.ownerInbox[key] = { status: 'received', at: now }
  await save()
  return true
}

// Safe to repeat after a restart: nothing has acted on this message yet.
export async function hold(msg) {
  try {
    state.ownerInbox[keyOf(msg)] = { status: 'queued', at: Date.now(), message: serialize(msg).toString('base64') }
    await save()
  } catch (err) {
    log('cannot keep this message for a restart:', err.message)
  }
}

export async function clear(keys) {
  const known = keys.filter(key => state.ownerInbox?.[key])
  if (!known.length) return
  for (const key of known) delete state.ownerInbox[key]
  await save()
}

export async function finish(msg) {
  const key = keyOf(msg)
  if (state.ownerInbox[key]?.status === 'received') await clear([key])
}

// Messages to repeat, and the number that may already have had an effect.
export async function recover(keys) {
  const messages = []
  const unsafe = []
  for (const key of keys) {
    const rec = state.ownerInbox[key]
    if (!rec) continue
    try {
      if (rec.status !== 'queued' || Date.now() - rec.at > TIMING.ownerMaxAgeMs) throw new Error('not safe to repeat')
      messages.push(deserialize(Buffer.from(rec.message, 'base64')))
    } catch { unsafe.push(key) }
  }
  await clear(unsafe)
  return { messages, unsafe: unsafe.length }
}
