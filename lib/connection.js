import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys'
import { mkdir } from 'node:fs/promises'
import { DIRS, TIMING } from './config.js'
import { log } from './log.js'
import { setSocket } from './context.js'
import { normalize, isBroadcast, userPart } from './jid.js'
import * as identity from './identity.js'
import * as contacts from './contacts.js'
import * as outbox from './outbox.js'
import { attach } from './handler.js'
import { showQr, requestPairingCode } from './pairing.js'
import { startScheduler } from '../scheduler.js'

let reconnectTimer = null
let attempt = 0
let currentSock = null

// A dropped connection used to call start() immediately, with no delay and no
// guard, so each attempt stacked another socket on the last. Back off instead.
function scheduleReconnect(reason) {
  if (reconnectTimer) return
  attempt += 1
  const capped = Math.min(TIMING.reconnectBaseMs * 2 ** (attempt - 1), TIMING.reconnectMaxMs)
  const delay = Math.round(capped * (0.5 + Math.random() / 2))
  log(`reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${attempt}, ${reason})`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    start().catch((err) => scheduleReconnect(`start failed: ${err.message}`))
  }, delay)
}

// Our own account's other devices (the owner's phone) stream sync traffic we
// can never decrypt after a re-pair, and every failure triggers a retry receipt
// that the server answers with another copy — a loop that never converges.
// We ignore that traffic outright: it is all fromMe, so it was discarded later
// anyway, just after paying for the decrypt attempt.
function shouldIgnoreJid(jid) {
  const value = normalize(jid)
  if (!value) return false
  if (isBroadcast(value)) return true
  const parts = identity.ownUserParts()
  return parts.size > 0 && parts.has(userPart(value))
}

export async function start() {
  if (currentSock) {
    // Otherwise the old socket's listeners keep firing against a connection we
    // have already replaced.
    try { currentSock.ev.removeAllListeners() } catch {}
    try { currentSock.end(undefined) } catch {}
    currentSock = null
    setSocket(null)
  }

  await mkdir(DIRS.creds, { recursive: true })
  await mkdir(DIRS.downloads, { recursive: true })

  const { state, saveCreds } = await useMultiFileAuthState(DIRS.creds)
  const { version } = await fetchLatestBaileysVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    markOnlineOnConnect: true,
    syncFullHistory: false,
    browser: ['Mac OS', 'Chrome', '14.4.1'],
    shouldIgnoreJid,
    // Default is 5 retry receipts per message. Combined with an undecryptable
    // peer that is the 5-second-forever loop we saw in the logs; 2 is enough
    // for a genuine transient failure.
    maxMsgRetryCount: 2,
    retryRequestDelayMs: 2000,
    // The startup "init queries" timed out at the 60s default on every boot.
    defaultQueryTimeoutMs: 90_000,
    keepAliveIntervalMs: 25_000,
    connectTimeoutMs: 45_000,
    getMessage: async () => undefined,
  })

  currentSock = sock
  setSocket(sock)

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => {
    contacts.remember(lid, jid)
    log('phone number share:', lid, '->', jid)
  })

  sock.ev.on('groupParticipants.update', (updates) => {
    for (const update of updates) {
      for (const participant of update.participants || []) {
        if (update.action === 'remove') identity.removeJid(participant)
        else if (update.action === 'add') identity.addJid(participant)
      }
    }
  })

  if (!state.creds.registered) requestPairingCode(sock)

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr && !state.creds.registered) showQr(qr).catch((err) => log('QR failed:', err.message))

    if (connection === 'open') {
      identity.adoptSocketUser(sock.user)
      attempt = 0
      log('Connected to WhatsApp as', sock.user?.id, '| known self jids:', identity.allJids().join(', '))
      outbox.flush().catch((err) => log('outbox flush error:', err.message))
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        log('logged out — not reconnecting; re-pair the device')
        return
      }
      log('connection closed, code:', code)
      scheduleReconnect(`close code ${code}`)
    }
  })

  attach(sock)
  await startScheduler(sock)
  return sock
}
