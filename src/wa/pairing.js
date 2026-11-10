import { mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import qrcodeTerminal from 'qrcode-terminal'
import QRCode from 'qrcode'
import { FILES, PAIR_PHONE_NUMBER } from '../config.js'
import { log } from '../log.js'

export async function showQr(qr) {
  log('Scan the QR code: WhatsApp > Linked Devices > Link a device')
  qrcodeTerminal.generate(qr, { small: true, color: false })
  await mkdir(dirname(FILES.qrPng), { recursive: true })
  await QRCode.toFile(FILES.qrPng, qr, { width: 400, margin: 1 })
    .then(() => log('QR also saved to', FILES.qrPng))
    .catch((err) => log('QR PNG failed:', err.message))
}

export function requestPairingCode(sock) {
  if (!PAIR_PHONE_NUMBER) return
  setTimeout(async () => {
    try {
      const code = await sock.requestPairingCode(PAIR_PHONE_NUMBER)
      log('===== PAIRING CODE =====')
      log('Phone: WhatsApp > Linked Devices > Link a device > "Link with phone number instead"')
      log(`Enter this code:   ${code.match(/.{1,2}/g).join(' ')}`)
    } catch (err) {
      log('pairing request failed:', err.message)
    }
  }, 1500)
}
