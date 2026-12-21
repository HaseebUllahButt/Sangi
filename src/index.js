import { OWNER, HELM } from './config.js'
import * as stateStore from './state.js'
import * as contacts from './wa/contacts.js'
import * as wa from './wa/connection.js'
import { startRetryLoop } from './wa/outbox.js'
import * as bridge from './bridge.js'
import * as helm from './helm.js'
import * as tools from './tools.js'
import * as routines from './routines.js'
import { onMessages, runRoutine, recoverOwnerInbox } from './chat.js'
import { log } from './log.js'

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

async function main() {
  if (!OWNER) throw new Error('set OWNER_NUMBER in .env (your number, digits only)')
  await stateStore.load()
  await contacts.load()
  await checkHelm()

  const runNow = (r) => routines.runOne(r, runRoutine)
  await bridge.start((name, args) => tools.run(name, args, { runNow }))

  const recoveryIds = Object.keys(stateStore.state.ownerInbox || {})
  let recovered = false
  await wa.start({
    onMessages,
    onOpen: async () => {
      if (!recovered) {
        recovered = true
        await recoverOwnerInbox(recoveryIds).catch((err) => log('inbox recovery failed:', err.message))
      }
      routines.start(runRoutine)
    },
  })
  startRetryLoop()
  log(`Sangi is up for +${OWNER}`)
}

let closing = false
function shutdown(signal) {
  if (closing) return
  closing = true
  log('shutting down on', signal)
  routines.stop()
  bridge.stop()
  process.exit(0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('unhandledRejection', (err) => log('unhandled:', err?.stack || err))

main().catch((err) => {
  log('start failed:', err.stack || err.message)
  process.exit(1)
})
