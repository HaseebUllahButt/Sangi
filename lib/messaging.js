import { LIMITS } from './config.js'
import { requireSocket, socket } from './context.js'
import { record as recordSent } from '../sent.js'

// Low-level sending. Everything that leaves the bot goes through sendMsg so
// that outbound ids are recorded — that is how a reply-to-the-bot is later
// recognised in a group.

export async function sendMsg(jid, content, opts) {
  const res = await requireSocket().sendMessage(jid, content, opts)
  if (Array.isArray(res)) {
    for (const item of res) recordSent(item?.key?.id)
  } else if (res?.key?.id) {
    recordSent(res.key.id)
  }
  return res
}

function chunk(text) {
  const chunks = []
  let current = ''
  for (const line of String(text).split('\n')) {
    if (current.length + line.length + 1 > LIMITS.maxText) {
      if (current) chunks.push(current)
      // A single line longer than the limit still has to be split.
      let rest = line
      while (rest.length > LIMITS.maxText) {
        chunks.push(rest.slice(0, LIMITS.maxText))
        rest = rest.slice(LIMITS.maxText)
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
  if (!text) return
  for (const part of chunk(text)) {
    await sendMsg(jid, { text: part }, { quoted })
  }
}

export async function presence(jid, state) {
  await socket()?.sendPresenceUpdate(state, jid).catch(() => {})
}

export async function markRead(key) {
  await socket()?.readMessages([key]).catch(() => {})
}
