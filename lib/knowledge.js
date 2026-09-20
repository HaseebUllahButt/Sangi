import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson, writeJson } from './store.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const FILE = join(ROOT, 'creds', 'knowledge.json')

let cache = null
let loaded = false

export async function load() {
  const data = await readJson(FILE, { entries: [] })
  cache = Array.isArray(data.entries) ? data : { entries: [] }
  loaded = true
  return cache
}

async function save() {
  await writeJson(FILE, cache)
}

export async function put({ type, key, value, meta = {} }) {
  if (!loaded) await load()
  const entry = {
    type: String(type),
    key: String(key),
    value,
    meta,
    at: Date.now(),
  }
  // upsert by type+key
  const idx = cache.entries.findIndex(e => e.type === entry.type && e.key === entry.key)
  if (idx >= 0) cache.entries[idx] = entry
  else cache.entries.push(entry)
  // keep last 200
  if (cache.entries.length > 200) cache.entries = cache.entries.slice(-200)
  await save()
  return entry
}

export async function get(type, key) {
  if (!loaded) await load()
  return cache.entries.find(e => e.type === type && e.key === key) || null
}

export async function getByType(type) {
  if (!loaded) await load()
  return cache.entries.filter(e => e.type === type)
}

export async function all() {
  if (!loaded) await load()
  return cache.entries
}

export function contextPart() {
  if (!cache || !cache.entries.length) return ''
  // Compact summary for main brain prompt
  const lines = cache.entries.slice(-10).map(e => `- [${e.type}:${e.key}] ${JSON.stringify(e.value).slice(0, 200)}`)
  return lines.join('\n')
}
