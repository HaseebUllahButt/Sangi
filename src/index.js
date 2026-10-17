import { OWNER_NUMBERS, DIRS } from './config.js'
import { log } from './log.js'
import * as contacts from './contacts.js'
import * as groups from './groups.js'
import * as behavior from './behavior.js'
import * as outbox from './outbox.js'
import * as access from './access.js'
import { deliver } from './deliver.js'
import { start } from './connection.js'
import { setDeliver, setTargetResolver, setBurstGate, setPrivilegedOrigin } from './scheduler.js'
import { digitsOf, sameNumber, isGroup } from './jid.js'
import { join } from 'node:path'

// Wiring only. Implementation lives in src/; this file only wires modules together.

function resolveTarget(digits) {
  const wanted = digitsOf(digits)
  for (const [pn, lid] of contacts.pairs()) {
    if (sameNumber(pn, wanted)) return lid
  }
  // A plain number is a valid WhatsApp JID; giving up here meant the scheduler
  // could only reach someone who had already messaged the bot.
  return wanted.length >= 8 ? `${wanted}@s.whatsapp.net` : null
}

import * as knowledge from './knowledge.js'
import * as invite from './invite.js'
import * as alias from './alias.js'

async function main() {
  await Promise.all([contacts.load(), groups.load(), behavior.load(), knowledge.load(), invite.load(), alias.load().catch(()=>{})])

  // Enforce invariant: unverified users must have no LLM context.
  // Stash and clear any wa-sessions that belong to now-unverified numbers so they always hit onboarding fresh.
  // If they re-verify later, handler restores stashed session.
  try {
    const { readFile } = await import('node:fs/promises')
    const waRaw = await readFile(join(DIRS.creds, 'wa-sessions.json'), 'utf8').catch(() => '{}')
    const map = JSON.parse(waRaw || '{}')
    const { stashSession } = await import('./brain.js')
    for (const jid of Object.keys(map)) {
      // Dispatch sub-sessions (parentJid::type) are not contacts — the LID part
      // resolves to an unverified-looking number and would get stashed, wiping
      // the sub-agent's context on every restart.
      if (isGroup(jid) || jid.includes('::')) continue
      // Resolve number for this jid via contacts or digits
      let digits = access.resolveSenderNumber({ jid, participant: '', senderPn: '' })
      if (!digits) digits = digitsOf(jid)
      if (!digits) continue
      const force = access.isForceUnverified(digits)
      const owner = access.isOwner(digits) && !force
      const verified = !force && (owner || invite.isVerified(digits))
      if (!verified && !owner) {
        try { await stashSession(jid); log('cleared unverified session', jid, digits) } catch (e) { log('clear failed', jid, e.message) }
      } else if (force) {
        // force-unverified owners also cleared (offboarded)
        try { await stashSession(jid); log('cleared force-unverified session', jid, digits) } catch {}
      }
    }
  } catch (e) { log('unverified cleanup failed:', e.message) }

  if (OWNER_NUMBERS.length === 0) {
    log('WARNING: ALLOWED_NUMBERS is empty — unknown direct messages are limited to invite onboarding.')
  } else {
    log('owners:', OWNER_NUMBERS.join(', '))
  }
  log('execution: private per-user Linux namespaces')

  setDeliver((jid, out) => deliver(jid, out, undefined))
  setTargetResolver(resolveTarget)
  setBurstGate(access.canSendRepeatedly)
  // A task queued from the admin's or an owner's own chat may name a number
  // that isn't a saved contact — that is them telling the bot who to text.
  setPrivilegedOrigin((jid) => {
    const digits = access.resolveSenderNumber({ jid, participant: '', senderPn: '' }) || digitsOf(jid)
    return Boolean(digits) && (access.isAdmin(digits) || access.isOwner(digits))
  })

  outbox.startRetryLoop()

  await start()
}

// The service manager owns restarts. Fatal failures exit so it can recover
// the process instead of leaving a partially initialized bot running.
main().catch((err) => {
  log('startup failed:', err?.stack || err?.message)
  process.exit(1)
})

process.on('unhandledRejection', (err) => {
  log('unhandled rejection:', err?.stack || err)
  process.exit(1)
})
process.on('uncaughtException', (err) => {
  log('uncaught exception:', err?.stack || err)
  process.exit(1)
})
