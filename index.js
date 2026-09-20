import { OWNER_NUMBERS, BRAIN_URL } from './lib/config.js'
import { log } from './lib/log.js'
import * as contacts from './lib/contacts.js'
import * as groups from './lib/groups.js'
import * as behavior from './lib/behavior.js'
import * as outbox from './lib/outbox.js'
import * as access from './lib/access.js'
import { deliver } from './lib/deliver.js'
import { start } from './lib/connection.js'
import { setDeliver, setTargetResolver, setBurstGate } from './scheduler.js'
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
import * as invite from './lib/invite.js'

async function main() {
  await Promise.all([contacts.load(), groups.load(), behavior.load(), knowledge.load(), dispatch.load(), invite.load()])

  if (OWNER_NUMBERS.length === 0) {
    log('WARNING: ALLOWED_NUMBERS is empty — every direct message will be answered.')
  } else {
    log('owners:', OWNER_NUMBERS.join(', '))
  }
  log('brain:', BRAIN_URL)

  setDeliver((jid, out) => deliver(jid, out, undefined))
  setTargetResolver(resolveTarget)
  setBurstGate(access.canSendRepeatedly)

  outbox.startRetryLoop()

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
