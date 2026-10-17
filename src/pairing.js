import { writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import qrcodeTerminal from 'qrcode-terminal'
import QRCode from 'qrcode'
import { FILES, PAIR_PHONE_NUMBER } from './config.js'
import { log } from './log.js'

async function writePublicQr(qr) {
  await mkdir(dirname(FILES.publicQrPng), { recursive: true })
  const dataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 1 })
  await writeFile(FILES.publicQrPng, dataUrl.split(',')[1], 'base64')
  await writeFile(FILES.publicQrRaw, qr, 'utf8')
}

export async function showQr(qr) {
  log('Scan QR code with WhatsApp > Linked Devices > Link a device')
  qrcodeTerminal.generate(qr, { small: true, color: false })
  await QRCode.toFile(FILES.qrPng, qr, { width: 400, margin: 1 })
    .then(() => log('QR also written to qr.png'))
    .catch((err) => log('QR PNG failed:', err.message))
  await writePublicQr(qr).catch((err) => log('public QR failed:', err.message))
}

export function requestPairingCode(sock) {
  if (!PAIR_PHONE_NUMBER) return
  setTimeout(async () => {
    try {
      const code = await sock.requestPairingCode(PAIR_PHONE_NUMBER)
      log('===== PAIRING CODE =====')
      log('Phone: WhatsApp > Linked Devices > Link a device > "Link with phone number instead"')
      log(`Enter this 8-digit code:   ${code.match(/.{1,2}/g).join(' ')}`)
    } catch (err) {
      log('pairing request failed:', err.message)
    }
  }, 1500)
}
