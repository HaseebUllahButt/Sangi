import { normalize, userPart } from './jid.js'

// Who the bot itself is. The account is shared with the owner's phone and any
// other linked device, so "me" has to mean every device of this account — not
// just the socket's own JID. That is what lets us drop the phone's own traffic
// instead of trying to answer it.

const jids = new Set()
let primaryNumber = ''

export function adoptSocketUser(user) {
  if (!user) return
  const id = normalize(user.id)
  if (id) {
    jids.add(id)
    primaryNumber = userPart(id)
  }
  const lid = normalize(user.lid)
  if (lid) jids.add(lid)
}

export function addJid(jid) {
  const value = normalize(jid)
  if (value) jids.add(value)
}

export function removeJid(jid) {
  jids.delete(normalize(jid))
}

export function botNumber() {
  return primaryNumber
}

export function allJids() {
  return [...jids]
}

// Every user-part we know ourselves by, device suffixes stripped.
export function ownUserParts() {
  const parts = new Set()
  if (primaryNumber) parts.add(primaryNumber)
  for (const jid of jids) {
    const part = userPart(jid)
    if (part) parts.add(part)
  }
  return parts
}

// True for any device of this account, including the owner's phone.
export function isMe(jid) {
  const value = normalize(jid)
  if (!value) return false
  if (jids.has(value)) return true
  const part = userPart(value)
  return Boolean(part) && ownUserParts().has(part)
}
