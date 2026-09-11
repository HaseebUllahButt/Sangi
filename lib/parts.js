import { textPart, filePart } from '../brain.js'
import { transcribe } from '../whisper.js'
import { saveMedia, mimeOf, extractDocxText } from './media.js'
import { presence } from './messaging.js'
import * as references from './references.js'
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

export function quotedImageMessage(m) {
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

function appendReference(parts, text, reference) {
  if (!reference || !references.looksLikeFollowup(text)) return
  const request = String(text || '').trim()
  parts.push(textPart(
    `[Reference-image execution rule: use the user's recent reference image as a Flow ingredient for this new image request. Exact reference file: ${reference.path}. Pass this exact path to generate_image.py with --reference. The user's current request text is: ${JSON.stringify(request)}. Treat that request as authoritative: the generated prompt must explicitly include every requested subject and action (for example, if the user asks for feet, it must ask for feet). Do not replace the request with a generic "recreate the reference" prompt, scenery, or another subject. Preserve the referenced subject/person only when the user asks for that.]`,
  ))
}

export async function build(m, { pendingInstruction = '', senderPn = '', reference = null, replyJid = m.key.remoteJid } = {}) {
  const msg = m.message

  if (msg.conversation) {
    const parts = [textPart(msg.conversation)]
    appendReference(parts, msg.conversation, reference)
    return parts
  }

  if (msg.extendedTextMessage?.text) {
    const parts = [textPart(msg.extendedTextMessage.text)]
    const quotedImage = quotedImageMessage(m)
    if (quotedImage) {
      try {
        const file = await saveMedia(quotedImage, `quoted-img-${Date.now()}`)
        parts.push(textPart(
          `[Quoted image available as the exact visual reference for Flow image generation. Reference file: ${file}. Do not try to inspect or attach this image in the chat model; if the user requests generation, pass this exact path to generate_image.py with --reference.]`,
        ))
        references.remember(m, senderPn, file, replyJid)
      } catch (err) {
        log('quoted image download failed:', err.message)
        parts.push(textPart('[The quoted image could not be downloaded.]'))
      }
    } else {
      appendReference(parts, msg.extendedTextMessage.text, reference)
    }
    return parts
  }

  if (msg.imageMessage) {
    const file = await saveMedia(m, `img-${Date.now()}`)
    references.remember(m, senderPn, file, replyJid)
    const caption = msg.imageMessage.caption?.trim()
    const instruction = caption || pendingInstruction
    const instructionText = instruction
      ? ` User instruction: ${instruction}. This requested subject/action is authoritative and must remain explicit in the generated prompt; do not replace it with a generic recreation of the reference or scenery.`
      : ' No generation instruction was attached. Do not infer one from earlier conversation; ask the user what they want generated with this reference.'
    return [textPart(
      `[Image sent by the user as the exact visual reference for Flow image generation. Reference file: ${file}. Do not try to inspect or attach this image in the chat model; if the user requests generation, pass this exact path to generate_image.py with --reference.]${instructionText}`,
    )]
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
