import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys'
import { mkdir } from 'node:fs/promises'
import { DIRS, TIMING } from '../config.js'
import { log } from '../log.js'
import { setSocket } from './context.js'
import { normalize, isBroadcast, userPart } from './jid.js'
import * as identity from './identity.js'
import * as contacts from './contacts.js'
import * as outbox from './outbox.js'
import { showQr, requestPairingCode } from './pairing.js'

let reconnectTimer = null
let attempt = 0
let currentSock = null
let handlers = { onMessages: () => {}, onOpen: () => {} }

// Back off between reconnects so attempts never stack sockets on each other.
function scheduleReconnect(reason) {
  if (reconnectTimer) return
  attempt += 1
  const capped = Math.min(TIMING.reconnectBaseMs * 2 ** (attempt - 1), TIMING.reconnectMaxMs)
  const delay = Math.round(capped * (0.5 + Math.random() / 2))
  log(`reconnecting in ${(delay / 1000).toFixed(1)}s (attempt ${attempt}, ${reason})`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    connect().catch((err) => scheduleReconnect(`start failed: ${err.message}`))
  }, delay)
}

// Our own other devices (the owner's phone) stream sync traffic we cannot
// decrypt after a re-pair. Each failure asks for another copy, forever. Skip it.
function shouldIgnoreJid(jid) {
  const value = normalize(jid)
  if (!value) return false
  if (isBroadcast(value)) return true
  const parts = identity.ownUserParts()
  return parts.size > 0 && parts.has(userPart(value))
}

export async function start(next) {
  handlers = { ...handlers, ...next }
  return connect()
}

// Show the bot as online all the time, so the owner sees it is there.
let onlineTimer = null
function stayOnline(sock) {
  clearInterval(onlineTimer)
  const ping = () => { if (currentSock === sock) sock.sendPresenceUpdate('available').catch(() => {}) }
  ping()
  onlineTimer = setInterval(ping, 60_000)
  onlineTimer.unref?.()
}

async function connect() {
  if (currentSock) {
    try { currentSock.ev.removeAllListeners() } catch {}
    try { currentSock.end(undefined) } catch {}
    currentSock = null
    setSocket(null)
  }

  await mkdir(DIRS.creds, { recursive: true })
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
    maxMsgRetryCount: 2,
    // Most messages from the owner fail the first read (the library mixes up
    // the two kinds of WhatsApp address), so the bot asks the sender again.
    // The library waits 5 s before that first ask, to ask the phone for a copy
    // first. Skip that wait: the "already asked" cache below makes it ask the
    // sender at once. Then wait only 0.25 s before the second ask.
    placeholderResendCache: { get: () => true, set: () => {}, del: () => {}, flushAll: () => {} },
    retryRequestDelayMs: 250,
    defaultQueryTimeoutMs: 90_000,
    keepAliveIntervalMs: 25_000,
    connectTimeoutMs: 45_000,
    getMessage: async () => undefined,
  })

  currentSock = sock
  setSocket(sock)

  sock.ev.on('creds.update', saveCreds)
  sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => contacts.remember(lid, jid))
  sock.ev.on('contacts.upsert', (list) => {
    for (const c of list || []) if (c?.id && (c.name || c.notify)) contacts.rememberName(c.id, c.name || c.notify)
  })

  if (!state.creds.registered) requestPairingCode(sock)

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update
    if (qr && !state.creds.registered) showQr(qr).catch((err) => log('QR failed:', err.message))

    if (connection === 'open') {
      identity.adoptSocketUser(sock.user)
      attempt = 0
      log('connected to WhatsApp as', sock.user?.id)
      stayOnline(sock)
      outbox.flush().catch((err) => log('outbox flush error:', err.message))
      Promise.resolve(handlers.onOpen(sock)).catch((err) => log('on open failed:', err.message))
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        log('logged out, not reconnecting. Delete creds/ and pair again.')
        return
      }
      log('connection closed, code:', code)
      scheduleReconnect(`close code ${code}`)
    }
  })

  sock.ev.on('messages.upsert', (event) => {
    Promise.resolve(handlers.onMessages(event)).catch((err) => log('message intake failed:', err.stack || err.message))
  })

  return sock
}
