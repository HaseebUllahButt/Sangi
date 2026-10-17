import { join } from 'node:path'
import { readJson, writeJson } from './store.js'
import { DIRS, ADMIN_NUMBERS } from './config.js'
import { digitsOf, isGroup, userPart } from './jid.js'
import * as contacts from './contacts.js'
import { readPrivateJson } from './isolation/tenants.js'

const FILE = join(DIRS.creds, 'knowledge.json')

let cache = null
let loaded = false

// Owner scoping:
//   owner = phone digits      -> only that user's contexts see the entry
//   owner = group jid         -> only that group's chat sees it (e.g. summaries)
//   owner = 'legacy'/missing  -> owners only (migrated on load)
//   shared = true             -> visible to everyone — for pure procedures only,
//                                never credentials, keys or personal data
export async function load() {
  const data = await readJson(FILE, { entries: [] })
  cache = Array.isArray(data.entries) ? data : { entries: [] }
  let migrated = false
  for (const e of cache.entries) {
    if (!e.owner) {
      e.owner = ADMIN_NUMBERS[0] || 'legacy'
      migrated = true
    }
  }
  loaded = true
  if (migrated) await save()
  return cache
}

async function save() {
  await writeJson(FILE, cache)
}

// Canonical owner key: phone digits for people (resolving @lid via contacts),
// the jid itself for groups.
export function resolveOwner(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (isGroup(raw)) return raw
  if (raw.endsWith('@lid')) return digitsOf(contacts.pnFor(raw) || userPart(raw))
  if (raw.includes('@')) return digitsOf(userPart(raw)) || raw
  return digitsOf(raw) || raw
}

function visibleToEntry(e, ownerKey) {
  if (e.shared === true) return true
  // Migrated/unowned entries are owner-only
  if (e.owner === 'legacy') return !ownerKey || ADMIN_NUMBERS.includes(ownerKey)
  // Caller with no identity sees only shared entries (handled above)
  if (!ownerKey) return false
  return e.owner === ownerKey
}

export async function put({ type, key, value, meta = {}, owner = '', shared = false }) {
  if (!loaded) await load()
  const ownerKey = resolveOwner(owner) || ADMIN_NUMBERS[0] || 'legacy'
  const entry = {
    type: String(type),
    key: String(key),
    value,
    meta,
    owner: ownerKey,
    shared: shared === true,
    at: Date.now(),
  }
  // upsert by type+key+owner
  const idx = cache.entries.findIndex(e => e.type === entry.type && e.key === entry.key && e.owner === ownerKey)
  if (idx >= 0) cache.entries[idx] = entry
  else cache.entries.push(entry)
  if (cache.entries.length > 200) cache.entries = cache.entries.slice(-200)
  await save()
  return entry
}

export async function get(type, key, owner = '') {
  if (!loaded) await load()
  const ownerKey = resolveOwner(owner)
  return cache.entries.find(e => e.type === type && e.key === key && visibleToEntry(e, ownerKey)) || null
}

export async function getByType(type, owner = '') {
  if (!loaded) await load()
  const ownerKey = resolveOwner(owner)
  return cache.entries.filter(e => e.type === type && visibleToEntry(e, ownerKey))
}

// Direct chats see the sender's own entries; groups see only that group's
// entries. Explicitly shared entries are visible in every context.
export async function visibleTo({ number = '', jid = '' } = {}) {
  if (!loaded) await load()
  if (isGroup(jid)) {
    return cache.entries.filter(e => e.shared === true || e.owner === jid)
  }
  const ownerKey = resolveOwner(number) || resolveOwner(jid)
  return cache.entries.filter(e => visibleToEntry(e, ownerKey))
}

export async function all() {
  if (!loaded) await load()
  return cache.entries
}

// Formatted block for prompt injection — only entries this owner may see.
export async function contextFor({ number = '', jid = '', limit = 5, privateDirectory = '' } = {}) {
  let list = await visibleTo({ number, jid })
  if (privateDirectory) {
    const own = await readPrivateJson(privateDirectory, 'knowledge.json', { entries: [] })
    const ownerKey = isGroup(jid) ? jid : resolveOwner(number)
    const local = (Array.isArray(own.entries) ? own.entries : []).filter(e => e.owner === ownerKey)
    const merged = new Map(list.map(e => [`${e.owner}:${e.type}:${e.key}`, e]))
    for (const entry of local) merged.set(`${entry.owner}:${entry.type}:${entry.key}`, entry)
    list = [...merged.values()]
  }
  if (!list.length) return ''
  const lines = list.slice(-limit).map(e => `[${e.type}:${e.key}] ${JSON.stringify(e.value).slice(0, 180)}`)
  return lines.join('\n')
}
