// Pure helpers for WhatsApp JIDs. No state, no I/O — everything else builds on
// these so that "is this the same person?" is answered in exactly one place.

// WhatsApp hands us the same human as `92300...@s.whatsapp.net`, as
// `2061...@lid`, and with a `:3` device suffix. Normalising early is what keeps
// the allowlist from silently failing to match.

const MIN_NUMBER_LENGTH = 6

export function digitsOf(value) {
  return String(value || '').replace(/[^0-9]/g, '')
}

export function normalize(jid) {
  return String(jid || '').toLowerCase().trim()
}

export function isGroup(jid) {
  return normalize(jid).endsWith('@g.us')
}

export function isLid(jid) {
  return normalize(jid).endsWith('@lid')
}

export function isPhoneJid(jid) {
  return normalize(jid).endsWith('@s.whatsapp.net')
}

export function isBroadcast(jid) {
  const value = normalize(jid)
  return value.endsWith('@broadcast') || value.endsWith('@newsletter')
}

// "923009876543:3@s.whatsapp.net" -> "923009876543"
export function userPart(jid) {
  return normalize(jid).split('@')[0].split(':')[0]
}

export function deviceOf(jid) {
  const user = normalize(jid).split('@')[0]
  const index = user.indexOf(':')
  return index < 0 ? '0' : user.slice(index + 1)
}

// Numbers reach us with and without country prefixes, so compare on suffix.
// The length floor matters: without it a 2-digit allowlist entry would match
// every number on WhatsApp.
export function sameNumber(a, b) {
  const left = digitsOf(a)
  const right = digitsOf(b)
  if (left.length < MIN_NUMBER_LENGTH || right.length < MIN_NUMBER_LENGTH) return false
  return left === right || left.endsWith(right) || right.endsWith(left)
}
