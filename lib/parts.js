import { textPart, filePart, imagePart } from '../brain.js'
import { transcribe } from '../whisper.js'
import { saveMedia, mimeOf, extractDocxText } from './media.js'
import { presence } from './messaging.js'
import * as identity from './identity.js'
import { log } from './log.js'

// Converts an inbound WhatsApp message into the parts the agent understands.

export function firstTextOf(m) {
  const msg = m.message || {}
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    ''
  )
}

export function contextInfoOf(m) {
  const msg = m.message || {}
  return (
    msg.extendedTextMessage?.contextInfo ||
    msg.imageMessage?.contextInfo ||
    msg.videoMessage?.contextInfo ||
    msg.documentMessage?.contextInfo ||
    {}
  )
}

function quotedImageMessage(m) {
  const context = m.message?.extendedTextMessage?.contextInfo
  const quoted = context?.quotedMessage
  if (!quoted?.imageMessage) return null
  return {
    key: {
      remoteJid: m.key.remoteJid,
      id: context.stanzaId,
      participant: context.participant || context.quotedParticipant,
      fromMe: identity.isMe(context.participant || context.quotedParticipant),
    },
    message: { imageMessage: quoted.imageMessage },
  }
}

export async function build(m) {
  const msg = m.message

  if (msg.conversation) {
    return [textPart(msg.conversation)]
  }

  if (msg.extendedTextMessage?.text) {
    const parts = [textPart(msg.extendedTextMessage.text)]
    const quotedImage = quotedImageMessage(m)
    if (quotedImage) {
      try {
        const file = await saveMedia(quotedImage, `quoted-img-${Date.now()}`)
        parts.push(imagePart(file))
      } catch (err) {
        log('quoted image download failed:', err.message)
        parts.push(textPart('[The quoted image could not be downloaded.]'))
      }
    }
    return parts
  }

  if (msg.imageMessage) {
    const file = await saveMedia(m, `img-${Date.now()}`)
    const caption = msg.imageMessage.caption?.trim()
    return [
      imagePart(file),
      textPart(caption || '[The user sent an image. Inspect it and respond to any implied or stated request.]'),
    ]
  }

  if (msg.audioMessage || msg.pttMessage) {
    const file = await saveMedia(m, `audio-${Date.now()}`)
    await presence(m.key.remoteJid, 'recording')
    const text = await transcribe(file, mimeOf(m))
    return [textPart(text ? `[Voice note from the user: "${text}"]` : '[Voice note (unintelligible)]')]
  }

  if (msg.videoMessage || msg.documentMessage) {
    const file = await saveMedia(m, `file-${Date.now()}`)
    const parts = [textPart(`[File sent by the user: ${file}]`), filePart(file)]
    if (file.toLowerCase().endsWith('.docx')) {
      const text = await extractDocxText(file)
      if (text) parts.push(textPart(`[Docx contents:\n${text}]`))
    }
    return parts
  }

  if (msg.locationMessage) {
    const { degreesLatitude, degreesLongitude } = msg.locationMessage
    return [textPart(`[Location: ${degreesLatitude}, ${degreesLongitude}]`)]
  }

  return null
}
