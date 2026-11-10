import { FILES } from '../config.js'
import { readJson, writeJson } from '../store.js'
import { normalize, digitsOf, isPhoneJid, userPart } from './jid.js'
import { log } from '../log.js'

// Maps a contact's @lid identity to their phone number, and remembers the
// names people show on WhatsApp so "message Ali" can find Ali.

const lidToPn = new Map()
const pnToLid = new Map()
const names = new Map() // digits -> display name
let saveTimer = null

export async function load() {
  const saved = await readJson(FILES.lidMap, {})
  const map = saved?.lids || saved || {}
  for (const [lid, pn] of Object.entries(map)) {
    if (typeof pn === 'string') remember(lid, pn, { persist: false })
  }
  for (const [num, name] of Object.entries(saved?.names || {})) names.set(num, name)
  log('contacts loaded:', lidToPn.size, 'ids,', names.size, 'names')
}

function scheduleSave() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    const body = { lids: Object.fromEntries(lidToPn), names: Object.fromEntries(names) }
    writeJson(FILES.lidMap, body).catch((err) => log('contacts save failed:', err.message))
  }, 1000)
  saveTimer.unref?.()
}

export function remember(lid, pn, { persist = true } = {}) {
  const key = normalize(lid)
  const value = String(pn || '')
  if (!key || !value) return
  if (lidToPn.get(key) === value) return
  lidToPn.set(key, value)
  const digits = digitsOf(userPart(value))
  if (digits) pnToLid.set(digits, key)
  if (persist) scheduleSave()
}

export function rememberName(jid, name) {
  const number = numberOf(jid)
  const clean = String(name || '').trim().slice(0, 60)
  if (!number || !clean || names.get(number) === clean) return
  names.set(number, clean)
  scheduleSave()
}

// Phone digits for any JID form, or '' when we do not know it yet.
export function numberOf(jid) {
  const key = normalize(jid)
  if (!key) return ''
  const direct = lidToPn.get(key)
  if (direct) return digitsOf(userPart(direct))
  if (isPhoneJid(key)) return digitsOf(userPart(key))
  return ''
}

export function nameOf(number) {
  return names.get(digitsOf(number)) || ''
}

export function lidFor(number) {
  return pnToLid.get(digitsOf(number)) || ''
}

// Find people by part of their name or number.
export function search(query) {
  const q = String(query || '').toLowerCase().trim()
  if (!q) return []
  const qDigits = digitsOf(q)
  const out = []
  for (const [number, name] of names) {
    if (name.toLowerCase().includes(q) || (qDigits.length >= 4 && number.includes(qDigits))) out.push({ number, name })
    if (out.length >= 10) break
  }
  return out
}
