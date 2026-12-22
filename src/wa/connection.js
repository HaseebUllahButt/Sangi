import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
} from '@whiskeysockets/baileys'
import { mkdir } from 'node:fs/promises'
import { DIRS, TIMING } from '../config.js'
import { log } from '../log.js'
import { setSocket } from './context.js'
import * as identity from './identity.js'
import * as contacts from './contacts.js'
import * as outbox from './outbox.js'
import { showQr, requestPairingCode } from './pairing.js'
import { resolveVersion, rememberVersion, rejectVersion } from './version.js'

const CLIENT_VERSION_REJECTED = 405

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
  const version = await resolveVersion()

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    markOnlineOnConnect: true,
    syncFullHistory: false,
    browser: ['Mac OS', 'Chrome', '14.4.1'],
    // Let Baileys acknowledge status updates and process linked-device keys.
    // Its ignore hook sends a negative acknowledgment for skipped messages.
    shouldIgnoreJid: () => false,
    maxMsgRetryCount: 2,
    retryRequestDelayMs: 250,
    defaultQueryTimeoutMs: 90_000,
    keepAliveIntervalMs: 25_000,
    connectTimeoutMs: 45_000,
    getMessage: async () => undefined,
  })

  currentSock = sock
  setSocket(sock)

  sock.ev.on('creds.update', saveCreds)
  // The library tells us which @lid id belongs to which phone number.
  sock.ev.on('lid-mapping.update', ({ lid, pn }) => { if (lid && pn) contacts.remember(lid, pn) })
  const learn = (list) => {
    for (const c of list || []) {
      if (c?.lid && c.phoneNumber) contacts.remember(c.lid, c.phoneNumber)
      if (c?.id && (c.name || c.notify)) contacts.rememberName(c.id, c.name || c.notify)
    }
  }
  sock.ev.on('contacts.upsert', learn)
  sock.ev.on('contacts.update', learn)

  if (!state.creds.registered) requestPairingCode(sock)

  let openedAt
  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update
    if (qr && !state.creds.registered) showQr(qr).catch((err) => log('QR failed:', err.message))

    if (connection === 'open') {
      identity.adoptSocketUser(sock.user)
      openedAt = performance.now()
      log('connected to WhatsApp as', sock.user?.id)
      rememberVersion(version).catch((err) => log('could not save WhatsApp version:', err.message))
      stayOnline(sock)
      outbox.flush().catch((err) => log('outbox flush error:', err.message))
      Promise.resolve(handlers.onOpen(sock)).catch((err) => log('on open failed:', err.message))
    }

    if (connection === 'close') {
      clearInterval(onlineTimer)
      setSocket(null)
      // A socket can open and fail again within seconds. Back off until it
      // stays open for at least one full reconnect interval.
      if (openedAt !== undefined && performance.now() - openedAt >= TIMING.reconnectMaxMs) attempt = 0
      const code = lastDisconnect?.error?.output?.statusCode
      if (code === DisconnectReason.loggedOut) {
        log('logged out, not reconnecting. Delete creds/ and pair again.')
        return
      }
      log('connection closed, code:', code)
      if (code === CLIENT_VERSION_REJECTED) {
        rejectVersion(version)
        log(`WhatsApp rejected version ${version.join('.')}; checking for a different version`)
      }
      scheduleReconnect(`close code ${code}`)
    }
  })

  sock.ev.on('messages.upsert', (event) => {
    Promise.resolve(handlers.onMessages(event)).catch((err) => log('message intake failed:', err.stack || err.message))
  })

  return sock
}
