import { join } from 'node:path'
import { readJson, writeJson } from './store.js'
import { DIRS } from './config.js'

// Dispatched jobs run in their own opencode sub-session, so the chat's main
// session never sees them. Without a bridge the next message ("send it to me",
// "where is the notebook?") is answered by a brain with no idea what just
// happened, and it invents an answer. These notes are the missing memory: a
// short, per-chat record of background outcomes, injected on the next turn.

const DIR = join(DIRS.creds, 'notes')
const MAX_NOTES = 12

const cache = new Map()

function safeKey(sessionId) {
  return String(sessionId || 'chat').replace(/[^a-zA-Z0-9@._:-]/g, '_').slice(0, 120)
}

async function loadList(key) {
  if (cache.has(key)) return cache.get(key)
  // Share the first read too, otherwise simultaneous appends lose one list.
  const loading = readJson(join(DIR, `${key}.json`), []).then(list => Array.isArray(list) ? list : [])
  cache.set(key, loading)
  return loading
}

export async function append(sessionId, text) {
  const body = String(text || '').replace(/\s+/g, ' ').trim()
  if (!body) return
  const key = safeKey(sessionId)
  const list = await loadList(key)
  list.push({ at: Date.now(), text: body.slice(0, 600) })
  if (list.length > MAX_NOTES) list.splice(0, list.length - MAX_NOTES)
  await writeJson(join(DIR, `${key}.json`), list).catch(() => {})
}

export async function contextFor(sessionId, limit = 6) {
  const list = await loadList(safeKey(sessionId))
  if (!list.length) return ''
  return list.slice(-limit).map((n) => `- ${n.text}`).join('\n')
}

export async function clear(sessionId) {
  const key = safeKey(sessionId)
  cache.set(key, [])
  await writeJson(join(DIR, `${key}.json`), []).catch(() => {})
}
