import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson, writeJson } from './store.js'
import { digitsOf } from './jid.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const FILE = join(ROOT, 'creds', 'bot-alias.json')

let map = null // digits -> name

export async function load() {
  const data = await readJson(FILE, {})
  map = data && typeof data === 'object' ? data : {}
}

async function ensure() {
  if (map === null) await load()
}

export function getName(numberOrJid) {
  const d = digitsOf(numberOrJid)
  if (!d || !map) return 'Sangi'
  return map[d] || 'Sangi'
}

export function getRaw(numberOrJid) {
  const d = digitsOf(numberOrJid)
  if (!d || !map) return null
  return map[d] || null
}

export async function setName(numberOrJid, name) {
  await ensure()
  const d = digitsOf(numberOrJid)
  if (!d) return false
  const clean = String(name || '').trim().slice(0, 30).replace(/[^a-zA-Z0-9 _-]/g, '').trim()
  if (!clean || clean.length < 2 || clean.length > 30) return false
  map[d] = clean
  await writeJson(FILE, map)
  return clean
}

export async function clearName(numberOrJid) {
  await ensure()
  const d = digitsOf(numberOrJid)
  if (!d || !map[d]) return
  delete map[d]
  await writeJson(FILE, map)
}
