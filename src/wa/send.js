import { LIMITS } from '../config.js'
import { requireSocket, socket } from './context.js'
import * as recent from '../recent.js'

// Every message the bot sends goes through sendMsg, so its id is recorded.
// That is how "a reply to the bot" is recognised in a group.

const sentIds = new Set()

export function wasSent(id) {
  return Boolean(id) && sentIds.has(id)
}

function record(id) {
  if (!id) return
  sentIds.add(id)
  if (sentIds.size > 5000) sentIds.delete(sentIds.values().next().value)
}

export async function sendMsg(jid, content, opts) {
  const res = await requireSocket().sendMessage(jid, content, opts)
  for (const item of Array.isArray(res) ? res : [res]) record(item?.key?.id)
  return res
}

export function chunk(text, max = LIMITS.maxText) {
  const chunks = []
  let current = ''
  for (const line of String(text).split('\n')) {
    if (current.length + line.length + 1 > max) {
      if (current) chunks.push(current)
      let rest = line
      while (rest.length > max) {
        chunks.push(rest.slice(0, max))
        rest = rest.slice(max)
      }
      current = rest
    } else {
      current = current ? `${current}\n${line}` : line
    }
  }
  if (current) chunks.push(current)
  return chunks
}

export async function sendText(jid, text, quoted) {
  if (!String(text || '').trim()) return
  const ids = []
  for (const part of chunk(text)) {
    const result = await sendMsg(jid, { text: part, linkPreview: null }, quoted ? { quoted } : undefined)
    if (result?.key?.id) ids.push(result.key.id)
  }
  recent.sent(jid, text)
  return ids
}

export async function presence(jid, state) {
  await socket()?.sendPresenceUpdate(state, jid).catch(() => {})
}

export async function markRead(key) {
  await socket()?.readMessages([key]).catch(() => {})
}

// Keep changes on a single message in order. Slow reactions must never
// delay dispatch, a normal reply or a reaction on another message.
const reactions = new WeakMap()
export function react(key, emoji) {
  if (!key?.remoteJid || !key.id) return Promise.resolve()
  const previous = reactions.get(key) || Promise.resolve()
  const sent = previous.then(() => sendMsg(key.remoteJid, { react: { text: emoji, key } }))
    .then(() => {}, () => {})
  reactions.set(key, sent)
  return sent
}
