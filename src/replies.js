import { state, save } from './state.js'
import { OWNER } from './config.js'
import { sendText } from './wa/send.js'
import { log } from './log.js'

// Answers to the owner. When WhatsApp is away, the answer waits on disk and
// goes out after the connection is back.

const owner = `${OWNER}@s.whatsapp.net`
const KEEP = 50
const MAX_AGE = 24 * 60 * 60_000

export async function reply(text, quoted) {
  if (!String(text || '').trim()) return []
  try {
    return await sendText(owner, text, quoted) || []
  } catch (err) {
    log('answer waits for WhatsApp:', err.message)
    state.unsent = [...(state.unsent || []), { text, at: Date.now() }].slice(-KEEP)
    await save()
    return []
  }
}

let flushing = false
export async function flushReplies() {
  if (flushing) return
  flushing = true
  try {
    while (state.unsent?.length) {
      const next = state.unsent[0]
      if (Date.now() - next.at < MAX_AGE) {
        try { await sendText(owner, next.text) } catch { return }
      }
      state.unsent = state.unsent.filter(e => e !== next)
      await save()
    }
  } finally {
    flushing = false
  }
}
