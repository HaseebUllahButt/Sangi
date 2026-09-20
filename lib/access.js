import { OWNER_NUMBERS, ADMIN_NUMBERS, RATE } from './config.js'
import { digitsOf, isBroadcast, isGroup, isPhoneJid, sameNumber, userPart } from './jid.js'
import * as identity from './identity.js'
import * as contacts from './contacts.js'
import * as groups from './groups.js'
import * as invite from './invite.js'
import { RateLimiter } from './ratelimit.js'
import { parseCommand, isAdminCommand, isKnownCommand } from './command-spec.js'

// The single place that decides whether a message gets answered.
//
//   own phone / own devices  -> always ignored
//   direct message           -> owners and verified users; unknown users get
//                               invite-code onboarding only
//   group, not activated     -> ignored, except !activate from an admin
//   group, activated         -> anyone may talk, but only when addressing the
//                               bot, and guests are rate limited
//   control commands         -> admins only, wherever they are sent

const guestLimiter = new RateLimiter(RATE.guest)
const groupLimiter = new RateLimiter(RATE.group)

export function isOwner(value) {
  const digits = digitsOf(value)
  if (!digits) return false
  return OWNER_NUMBERS.some((owner) => sameNumber(owner, digits))
}

// Exactly one small set of admins holds every control power. Nobody can be
// promoted at runtime — membership is fixed by config at boot.
export function isAdmin(value) {
  const digits = digitsOf(value)
  if (!digits) return false
  return ADMIN_NUMBERS.some((admin) => sameNumber(admin, digits))
}

export function isVerified(value) {
  const d = digitsOf(value)
  if (!d) return false
  if (isOwner(d) || isAdmin(d)) return true
  try { return invite.isVerified(d) } catch { return false }
}

import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const FORCE_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'creds', 'force-unverified.json')
let forceUnverified = new Set()
try {
  const raw = readFileSync(FORCE_FILE, 'utf8')
  const data = JSON.parse(raw)
  forceUnverified = new Set((data.numbers || []).map(digitsOf).filter(Boolean))
} catch { forceUnverified = new Set() }

export function isForceUnverified(value) {
  const d = digitsOf(value)
  return d && forceUnverified.has(d)
}

function saveForceUnverified() {
  try {
    writeFileSync(FORCE_FILE, JSON.stringify({ numbers: [...forceUnverified] }, null, 2) + '\n')
  } catch {}
}

export function reloadForceUnverified() {
  try {
    const raw = readFileSync(FORCE_FILE, 'utf8')
    const data = JSON.parse(raw)
    forceUnverified = new Set((data.numbers || []).map(digitsOf).filter(Boolean))
  } catch { forceUnverified = new Set() }
  return forceUnverified
}

export function addForceUnverified(number) {
  const d = digitsOf(number)
  if (!d) return false
  if (forceUnverified.has(d)) return false
  forceUnverified.add(d)
  saveForceUnverified()
  return true
}

export function removeForceUnverified(number) {
  const d = digitsOf(number)
  if (!d) return false
  if (!forceUnverified.has(d)) return false
  forceUnverified.delete(d)
  saveForceUnverified()
  return true
}

export function listForceUnverified() {
  return [...forceUnverified]
}

// Full offboard: remove from verified, add to force-unverified, stash any existing session so it can be restored on re-verify.
// Keeps context stashed for later restore — unverified users have no active session.
export async function offboardNumber(number) {
  const d = digitsOf(number)
  if (!d) return { ok: false, reason: 'invalid number' }
  // Remove from verified list if present
  try {
    const inv = await import('./invite.js')
    if (inv.isVerified && inv.isVerified(d)) {
      await inv.unverify(d)
    }
  } catch {}
  // Add to force-unverified
  addForceUnverified(d)
  // Stash any active sessions for jids that map to this number
  try {
    const { stashSession } = await import('../brain.js')
    const jidsToStash = []
    // Check wa-sessions for matching jids
    try {
      const { readFile } = await import('node:fs/promises')
      const { join, dirname } = await import('node:path')
      const { fileURLToPath } = await import('node:url')
      const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
      const waRaw = await readFile(join(ROOT, 'creds', 'wa-sessions.json'), 'utf8')
      const map = JSON.parse(waRaw || '{}')
      for (const jid of Object.keys(map)) {
        // jid may be LID or phone jid; resolve via contacts or digitsOf
        const jidDigits = digitsOf(jid)
        if (sameNumber(jidDigits, d)) jidsToStash.push(jid)
        else {
          // try via lid-map
          try {
            const lidRaw = await readFile(join(ROOT, 'creds', 'lid-map.json'), 'utf8')
            const lidMap = JSON.parse(lidRaw || '{}')
            const pn = lidMap[jid] || ''
            if (pn && sameNumber(digitsOf(pn), d)) jidsToStash.push(jid)
          } catch {}
        }
      }
      // Also include phone jid variant
      const phoneJid = `${d}@s.whatsapp.net`
      if (map[phoneJid] && !jidsToStash.includes(phoneJid)) jidsToStash.push(phoneJid)
    } catch {}
    // Also resolve via contacts module if loaded
    try {
      const lid = contacts.lidFor(d)
      if (lid) {
        const { readFile: rf2 } = await import('node:fs/promises')
        const { join: j2, dirname: d2 } = await import('node:path')
        const { fileURLToPath: f2 } = await import('node:url')
        const ROOT2 = d2(d2(f2(import.meta.url)))
        const waRaw2 = await rf2(j2(ROOT2, 'creds', 'wa-sessions.json'), 'utf8').catch(()=> '{}')
        const map2 = JSON.parse(waRaw2 || '{}')
        if (map2[lid] && !jidsToStash.includes(lid)) jidsToStash.push(lid)
      }
    } catch {}
    for (const jid of jidsToStash) {
      try { await stashSession(jid) } catch {}
      const phoneJid = `${d}@s.whatsapp.net`
      if (phoneJid !== jid) {
        try { await stashSession(phoneJid) } catch {}
      }
    }
  } catch (e) {
    // non-fatal
  }
  return { ok: true, jids: [] }
}

export function hasOwners() {
  return OWNER_NUMBERS.length > 0
}

// Best effort resolution of the human behind a message to a phone number.
export function resolveSenderNumber({ jid, participant, senderPn }) {
  if (senderPn) return digitsOf(senderPn)
  const candidates = isGroup(jid) ? [participant] : [participant, jid]
  for (const candidate of candidates) {
    if (!candidate) continue
    const mapped = contacts.pnFor(candidate)
    if (mapped) return digitsOf(mapped)
  }
  for (const candidate of candidates) {
    if (candidate && isPhoneJid(candidate)) return userPart(candidate)
  }
  return ''
}

function decide(base, handle, reason, extra = {}) {
  return { ...base, handle, reason, ...extra }
}

export function evaluate(input) {
  const { jid, fromMe = false, participant = '', senderPn = '', text = '', addressed = false } = input

  const number = resolveSenderNumber({ jid, participant, senderPn })

  // Identity rule: never answer to "Sarah" — refuse until they stop, do not block
  if (typeof text === 'string' && /\bsarah\b/i.test(text)) {
    const sarahAdmin = isAdmin(number)
    const baseSarah = { number, owner: isOwner(number), admin: sarahAdmin, role: sarahAdmin ? 'admin' : isOwner(number) ? 'owner' : 'guest', command: parseCommand(text) }
    return decide(baseSarah, false, 'refuse: called Sarah', { notifySender: true })
  }

  const forceUnverifiedFlag = isForceUnverified(number)
  const admin = isAdmin(number) && !forceUnverifiedFlag
  const owner = isOwner(number) && !forceUnverifiedFlag
  const verified = !forceUnverifiedFlag && isVerified(number)
  const command = parseCommand(text)
  const role = forceUnverifiedFlag ? 'guest_unverified' : admin ? 'admin' : owner ? 'owner' : verified ? 'verified' : 'guest_unverified'
  const base = { number, admin, owner, verified, role, command, forceUnverified: forceUnverifiedFlag }

  // Anything this account sent itself — the owner's phone, another linked
  // device, or the bot's own replies syncing back.
  if (fromMe) return decide(base, false, 'own message')
  if (participant && identity.isMe(participant)) return decide(base, false, 'own device')
  if (!isGroup(jid) && identity.isMe(jid)) return decide(base, false, 'own device')
  if (isBroadcast(jid)) return decide(base, false, 'broadcast or status')

  return isGroup(jid) ? evaluateGroup(input, base) : evaluateDirect(base)
}

function evaluateDirect(base) {
  if (!hasOwners()) return decide(base, true, 'no allowlist configured')
  if (base.admin) return decide(base, true, 'admin dm')
  if (base.owner || base.verified) {
    // Nobody below admin runs control commands — owners and verified users
    // alike get refused here and again in commands.dispatch (defense in depth).
    if (base.command && isAdminCommand(base.command.name)) {
      return decide(base, false, `!${base.command.name} is admin-only`, { notifySender: true })
    }
    return decide(base, true, base.owner ? 'owner dm' : 'verified dm')
  }
  // Unverified — allow only onboarding/verify flow, still handled but limited.
  // Even if they send !reset etc, they get onboarding, not the command.
  return decide(base, true, 'unverified onboarding', { role: 'guest_unverified' })
}

function evaluateGroup(input, base) {
  const { jid, addressed } = input
  const { admin, owner, command, number } = base
  const active = groups.isActive(jid)

  if (!active) {
    // The one thing that works in a group the bot is switched off in.
    if (command?.name === 'activate' && admin) return decide(base, true, 'activation')
    return decide(base, false, 'group not activated')
  }

  // Control commands stay admin-only no matter who is in the group.
  if (command && isAdminCommand(command.name) && !admin) {
    return decide(base, false, `!${command.name} is admin-only`, { notifySender: true })
  }

  // In an active group the bot answers when spoken to: a command, an @mention,
  // or a reply to something it said. Otherwise it would answer every message.
  if (!command && !addressed) return decide(base, false, 'not addressed')

  if (command && !isKnownCommand(command.name)) {
    return decide(base, false, `unknown command !${command.name}`, { notifySender: true })
  }

  // Admins are exempt; everyone else gets metered, per person and per group.
  if (!admin) {
    const perSender = guestLimiter.check(`${jid}:${number || 'unknown'}`)
    if (!perSender.ok) {
      return decide(base, false, 'sender rate limit', { notifySender: true, retryInMs: perSender.retryInMs })
    }
    const perGroup = groupLimiter.check(jid)
    if (!perGroup.ok) {
      return decide(base, false, 'group rate limit', { retryInMs: perGroup.retryInMs })
    }
  }

  return decide(base, true, admin ? 'admin in group' : owner ? 'owner in group' : 'guest in group')
}

// Direct messages from owners skip the limiter entirely; this exists so the
// scheduler can ask the same question before firing repeat sends at someone.
export function canSendRepeatedly(jid) {
  const target = String(jid || '').toLowerCase()
  if (!target) return false
  if (isGroup(target)) return groups.isActive(target)
  const digits = userPart(target)
  if (!digits) return false
  if (isOwner(digits)) return true
  if (contacts.isKnown(target)) return true
  return contacts.knownNumbers().some((known) => sameNumber(known, digits))
}
