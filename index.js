import { OWNER_NUMBERS, BRAIN_URL } from './lib/config.js'
import { log } from './lib/log.js'
import * as contacts from './lib/contacts.js'
import * as groups from './lib/groups.js'
import * as behavior from './lib/behavior.js'
import * as outbox from './lib/outbox.js'
import * as access from './lib/access.js'
import { deliver } from './lib/deliver.js'
import { start } from './lib/connection.js'
import { setDeliver, setTargetResolver, setBurstGate, setPrivilegedOrigin } from './scheduler.js'
import { digitsOf, sameNumber } from './lib/jid.js'
import { watch } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './lib/config.js'

// Wiring only. Everything with behaviour of its own lives in lib/.

function resolveTarget(digits) {
  const wanted = digitsOf(digits)
  for (const [pn, lid] of contacts.pairs()) {
    if (sameNumber(pn, wanted)) return lid
  }
  // A plain number is a valid WhatsApp JID; giving up here meant the scheduler
  // could only reach someone who had already messaged the bot.
  return wanted.length >= 8 ? `${wanted}@s.whatsapp.net` : null
}

import * as knowledge from './lib/knowledge.js'
import * as dispatch from './lib/dispatch.js'
import * as handler from './lib/handler.js'
import * as invite from './lib/invite.js'
import * as alias from './lib/alias.js'
import * as portal from './lib/portal.js'

async function main() {
  await Promise.all([contacts.load(), groups.load(), behavior.load(), knowledge.load(), dispatch.load(), invite.load(), alias.load().catch(()=>{})])

  // Enforce invariant: unverified users must have no LLM context.
  // Stash and clear any wa-sessions that belong to now-unverified numbers so they always hit onboarding fresh.
  // If they re-verify later, handler restores stashed session.
  try {
    const { readFile } = await import('node:fs/promises')
    const waRaw = await readFile(join(ROOT, 'creds/wa-sessions.json'), 'utf8').catch(() => '{}')
    const map = JSON.parse(waRaw || '{}')
    const { stashSession } = await import('./brain.js')
    for (const jid of Object.keys(map)) {
      // Dispatch sub-sessions (parentJid::type) are not contacts — the LID part
      // resolves to an unverified-looking number and would get stashed, wiping
      // the sub-agent's context on every restart.
      if (jid.includes('::')) continue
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
    log('WARNING: ALLOWED_NUMBERS is empty — every direct message will be answered.')
  } else {
    log('owners:', OWNER_NUMBERS.join(', '))
  }
  log('brain:', BRAIN_URL)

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

  // Per-user Portal MCP servers are registered on the brain at runtime (never
  // in opencode.json — that would trigger the restart watcher). Re-sync them
  // here so they survive restarts of either process.
  portal.syncLive().catch((e) => log('portal sync failed:', e.message))

  await start()
}

// Auto-restart on code/config changes — protects context, doesn't disturb other sessions
function setupAutoRestart() {
  const watchPaths = ['AGENTS.md', 'brain.js', 'scheduler.js', 'index.js', 'opencode.json', 'lib']
  let timer = null
  let restarting = false
  const trigger = (path) => {
    if (restarting) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(async () => {
      restarting = true
      log('auto-restart: change detected in', path, '— restarting gracefully (context preserved)')
      // Notify active chats that we're restarting — dispatch state and knowledge are persisted
      try {
        const { socket } = await import('./lib/context.js')
        const sock = socket()
        if (sock) {
          const { activity } = await import('./scheduler.js')
          // activity is a Map of jid -> lastActive
          const now = Date.now()
          for (const [jid, ts] of activity.entries()) {
            if (now - ts < 5 * 60 * 1000) {
              try { await sock.sendMessage(jid, { text: 'Restarting — your jobs will resume in a sec, context preserved.' }) } catch {}
            }
          }
        }
      } catch {}
      // A dispatched sub-agent may still be running — the edit that triggered
      // this restart may even have come from it. Give in-flight jobs time to
      // land (cap 10 min) instead of killing them mid-run. The same goes for an
      // ordinary reply: editing lib/ or scheduler.js is exactly what the bot
      // does while debugging itself, so the turn that triggered this restart is
      // usually still mid-answer.
      const deadline = Date.now() + 10 * 60 * 1000
      while ((dispatch.activeCount() > 0 || handler.activeReplies() > 0) && Date.now() < deadline) {
        log('auto-restart: waiting on', dispatch.activeCount(), 'dispatch job(s) and', handler.activeReplies(), 'reply/replies')
        await new Promise((r) => setTimeout(r, 5_000))
      }
      // Let current queues drain briefly, then exit for systemd to restart
      setTimeout(() => process.exit(0), 2500)
    }, 1500)
  }
  for (const p of watchPaths) {
    try {
      watch(join(ROOT, p), { recursive: p === 'lib' }, (event, filename) => {
        if (filename && filename.endsWith('.tmp')) return
        trigger(filename || p)
      })
    } catch {}
  }
  log('auto-restart watcher active (AGENTS.md, brain.js, lib/, etc) — context preserved on restart')
}

setupAutoRestart()

// Startup hits the network (fetchLatestBaileysVersion). Exiting on a transient
// DNS failure just handed the same tight loop to systemd, so retry in process.
main().catch((err) => {
  log('initial start failed:', err?.stack || err?.message)
  setTimeout(() => {
    main().catch((retryErr) => {
      log('retry failed, exiting for systemd to restart:', retryErr?.message)
      process.exit(1)
    })
  }, 10_000)
})

process.on('unhandledRejection', (err) => log('unhandled rejection:', err?.stack || err))
process.on('uncaughtException', (err) => log('uncaught exception:', err?.stack || err))
