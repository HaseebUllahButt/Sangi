import { OWNER, HELM, TIMING } from './config.js'
import * as stateStore from './state.js'
import * as contacts from './wa/contacts.js'
import * as wa from './wa/connection.js'
import { startRetryLoop } from './wa/outbox.js'
import * as bridge from './bridge.js'
import * as helm from './helm.js'
import { syncSidebar } from './brain.js'
import * as tools from './tools.js'
import * as routines from './routines.js'
import { onMessages, runRoutine, resumeTasks, recoverOwnerInbox } from './chat.js'
import { flushReplies } from './replies.js'
import { log, protectSignalLogs } from './log.js'

async function checkHelm() {
  try {
    const list = await helm.accounts()
    const mine = list.find((a) => a.id === HELM.account)
    if (!mine) log(`warning: Helm has no account "${HELM.account}". Accounts: ${list.map((a) => a.id).join(', ')}`)
    else if (!mine.available) log(`warning: Helm account "${HELM.account}" is not signed in`)
    else log(`brain: Helm account ${HELM.account} (${mine.engine})`)
  } catch (err) {
    log('warning: cannot reach Helm:', err.message)
  }
}

// Repeat what no agent had, and follow the work that agents have. Helm can start
// after the bot, for example when the machine reboots.
async function pickUp(keys) {
  for (let n = 0; n < 12 && !await helm.accounts().then(() => true, () => false); n++) {
    await new Promise(resolve => setTimeout(resolve, 10_000))
  }
  await recoverOwnerInbox(keys)
  await resumeTasks()
}

async function main() {
  if (!OWNER) throw new Error('set OWNER_NUMBER in .env (your number, digits only)')
  await stateStore.load()
  await contacts.load()
  await checkHelm()
  await syncSidebar().catch(err => log('could not update sidebar:', err.message))

  const runNow = (r) => routines.runOne(r, runRoutine)
  await bridge.start((name, args) => tools.run(name, args, { runNow }))

  // Only messages from before this start. New ones take the normal way in.
  let waiting = Object.keys(stateStore.state.ownerInbox)
  await wa.start({
    onMessages,
    onOpen: () => {
      routines.start(runRoutine)
      flushReplies().catch(err => log('could not send waiting answers:', err.message))
      if (!waiting) return
      const keys = waiting
      waiting = null
      pickUp(keys).catch(err => log('could not pick up earlier work:', err.message))
    },
  })
  startRetryLoop()
  setInterval(() => flushReplies().catch(() => {}), TIMING.outboxRetryMs).unref()
  log(`Sangi is up for +${OWNER}`)
}

let closing = false
function shutdown(signal) {
  if (closing) return
  closing = true
  log('shutting down on', signal)
  routines.stop()
  bridge.stop()
  // Let the last change reach the disk.
  const limit = new Promise(resolve => setTimeout(resolve, 3000))
  Promise.race([stateStore.save(), limit]).catch(() => {}).finally(() => process.exit(0))
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('unhandledRejection', (err) => log('unhandled:', err?.stack || err))

protectSignalLogs()
main().catch((err) => {
  log('start failed:', err.stack || err.message)
  process.exit(1)
})
