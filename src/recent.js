import { state, save } from './state.js'
import { OWNER } from './config.js'
import { log } from './log.js'

// The last WhatsApp messages with the owner, both ways. Every task runs in its
// own chat, so without this a new task cannot know what "this" or "more" means.
const KEEP = 40
const MAX_AGE = 3 * 24 * 60 * 60_000
const SECRET = /\b(password|passwd|passcode|pwd|pin|otp|cvv)\b/i
const ownerJid = `${OWNER}@s.whatsapp.net`

export function note(who, text, id) {
  let line = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!line) return
  state.recent ||= []
  if (id && state.recent.some(e => e.id === id)) return
  if (who === 'owner' && SECRET.test(line)) line = '[private detail, not kept]'
  state.recent.push({ at: Date.now(), who, text: line.length > 900 ? `${line.slice(0, 900)}...` : line, id })
  if (state.recent.length > KEEP) state.recent.splice(0, state.recent.length - KEEP)
  save().catch(err => log('cannot save the recent chat:', err.message))
}

// Everything the bot sends the owner passes here, so no caller has to remember.
export function sent(jid, text) {
  if (jid === ownerJid) note('sangi', text)
}

// Lines after `since`, oldest first, without the messages in `skip`.
export function lines({ skip = [], since = 0, max = 14 } = {}) {
  const from = Math.max(since, Date.now() - MAX_AGE)
  return (state.recent || [])
    .filter(e => e.at > from && !(e.id && skip.includes(e.id)))
    .slice(-max)
    .map(e => `${e.who === 'owner' ? 'Owner' : 'You'}: ${e.text}`)
}
