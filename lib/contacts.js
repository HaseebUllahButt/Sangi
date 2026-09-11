import { FILES } from './config.js'
import { readJson, writeJson } from './store.js'
import { normalize, digitsOf, isPhoneJid, userPart } from './jid.js'
import { log } from './log.js'

// Maps between a contact's @lid identity and their real phone number. Without
// this the allowlist cannot recognise anyone whose messages arrive as a LID.

const lidToPn = new Map()
const pnToLid = new Map()
let saveTimer = null

export async function load() {
  const saved = await readJson(FILES.lidMap, {})
  for (const [lid, pn] of Object.entries(saved || {})) remember(lid, pn, { persist: false })
  log('contacts loaded:', lidToPn.size)
}

// The old code wrote this file on every single inbound message. Debounce it:
// the map changes rarely and a write per message is pure disk churn.
function scheduleSave() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    writeJson(FILES.lidMap, Object.fromEntries(lidToPn)).catch((err) => log('lid map save failed:', err.message))
  }, 1000)
  saveTimer.unref?.()
}

export function remember(lid, pn, { persist = true } = {}) {
  const key = normalize(lid)
  const value = String(pn || '')
  if (!key || !value) return
  if (lidToPn.get(key) === value) return
  lidToPn.set(key, value)
  const digits = digitsOf(value)
  if (digits) pnToLid.set(digits, key)
  if (persist) scheduleSave()
}

export function pnFor(jid) {
  const key = normalize(jid)
  if (!key) return ''
  const direct = lidToPn.get(key)
  if (direct) return direct
  // A plain phone JID already is the number.
  if (isPhoneJid(key)) return userPart(key)
  return ''
}

export function lidFor(digits) {
  return pnToLid.get(digitsOf(digits)) || ''
}

export function isKnown(jid) {
  return lidToPn.has(normalize(jid))
}

export function knownNumbers() {
  return [...pnToLid.keys()]
}

export function pairs() {
  return [...pnToLid.entries()]
}
