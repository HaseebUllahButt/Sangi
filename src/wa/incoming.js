import { getContentType } from '@whiskeysockets/baileys'
import { isGroup, isBroadcast, normalize, digitsOf, userPart, isPhoneJid } from './jid.js'
import * as identity from './identity.js'
import * as contacts from './contacts.js'
import { wasSent } from './send.js'
import { saveMedia, docxText, transcribe } from './media.js'
import { mimeFor } from './mime.js'
import { log } from '../log.js'

// Turns a raw WhatsApp message into one plain object the rest of the bot uses.
// Nothing outside src/wa/ needs to know Baileys message shapes.

const SKIP_TYPES = new Set([
  'protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage',
  'messageContextInfo', 'pollUpdateMessage', 'keepInChatMessage', 'call',
  // An album header arrives before its pictures and holds nothing itself.
  'albumMessage', 'encReactionMessage', 'pinInChatMessage', 'placeholderMessage',
  'secretEncryptedMessage',
])

function unwrap(message) {
  let msg = message || {}
  for (let i = 0; i < 4; i++) {
    const inner = msg.ephemeralMessage?.message || msg.viewOnceMessage?.message ||
      msg.viewOnceMessageV2?.message || msg.viewOnceMessageV2Extension?.message ||
      msg.documentWithCaptionMessage?.message || msg.associatedChildMessage?.message ||
      msg.editedMessage?.message
    if (!inner) break
    msg = inner
  }
  return msg
}

export function textOf(message) {
  const msg = unwrap(message)
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    ''
  )
}

function contextOf(msg) {
  const type = getContentType(msg)
  return (type && msg[type]?.contextInfo) || {}
}

function kindOf(msg) {
  if (msg.conversation || msg.extendedTextMessage) return 'text'
  if (msg.imageMessage) return 'image'
  if (msg.audioMessage) return 'voice'
  if (msg.videoMessage) return 'video'
  if (msg.documentMessage) return 'document'
  if (msg.stickerMessage) return 'sticker'
  if (msg.locationMessage || msg.liveLocationMessage) return 'location'
  if (msg.contactMessage) return 'contact'
  return 'other'
}

function senderNumber(m) {
  const key = m.key || {}
  const group = isGroup(key.remoteJid)
  const who = group ? key.participant : key.remoteJid
  // Newer WhatsApp versions send the phone number next to the @lid id.
  const alt = group ? (key.participantPn || key.participantAlt) : (key.senderPn || key.remoteJidAlt)
  if (alt && isPhoneJid(alt)) contacts.remember(who, alt)
  const number = contacts.numberOf(who) || (alt ? digitsOf(userPart(alt)) : '')
  return { jid: normalize(who), number }
}

// Returns null for messages that are not worth looking at.
export function parse(m) {
  if (!m?.message || !m.key?.remoteJid) return null
  const chat = normalize(m.key.remoteJid)
  if (isBroadcast(chat)) return null
  const msg = unwrap(m.message)
  const type = getContentType(msg)
  if (!type || SKIP_TYPES.has(type)) return null
  if (kindOf(msg) === 'other') log('message type without a reader:', type)
  const sender = senderNumber(m)
  const context = contextOf(msg)
  const quotedMsg = context.quotedMessage ? unwrap(context.quotedMessage) : null
  const quotedFrom = context.participant || context.quotedParticipant || ''
  if (m.pushName && sender.number) contacts.rememberName(sender.number, m.pushName)

  return {
    raw: m,
    id: m.key.id,
    key: m.key,
    chat,
    isGroup: isGroup(chat),
    fromMe: Boolean(m.key.fromMe) || identity.isMe(sender.jid),
    senderJid: sender.jid,
    number: sender.number,
    name: m.pushName || contacts.nameOf(sender.number) || '',
    kind: kindOf(msg),
    forwarded: Boolean(context.isForwarded || context.forwardingScore),
    filename: msg.documentMessage?.fileName,
    thumbnail: msg.imageMessage?.jpegThumbnail,
    text: textOf(msg).trim(),
    mentions: (context.mentionedJid || []).map(normalize),
    quoted: quotedMsg ? {
      id: context.stanzaId,
      fromBot: wasSent(context.stanzaId) || identity.isMe(quotedFrom),
      text: textOf(quotedMsg).trim(),
      kind: kindOf(quotedMsg),
      filename: quotedMsg.documentMessage?.fileName || '',
      message: quotedMsg,
      participant: quotedFrom,
    } : null,
    at: Number(m.messageTimestamp || 0) * 1000 || Date.now(),
  }
}

// In a group the bot answers only when spoken to: an @mention, a reply to its
// own message, or a message that starts with its name.
export function addressesBot(msg, botName) {
  if (!msg.isGroup) return true
  if (msg.mentions.some((jid) => identity.isMe(jid))) return true
  const own = identity.ownUserParts()
  if ([...msg.text.matchAll(/@(\d{5,})/g)].some(([, d]) => own.has(d))) return true
  if (msg.quoted?.fromBot) return true
  const name = String(botName || '').toLowerCase()
  return Boolean(name) && new RegExp(`^(hey |hi |yo |oi )?@?${name.replace(/[^a-z0-9]/g, '')}\\b`, 'i').test(msg.text)
}

// Downloads what the message carries and describes it in plain text for the
// model. Returns { text, files } where files are { path, mime }.
export async function content(msg, folder, { includePaths = true } = {}) {
  const notes = []
  const files = []
  const savedFiles = []
  let text = msg.text
  const m = msg.raw
  const inner = unwrap(m.message)

  try {
    if (msg.kind === 'image' || msg.kind === 'sticker') {
      const path = await saveMedia({ ...m, message: inner }, folder)
      files.push({ path, mime: mimeFor(path) })
      if (!text) notes.push('[They sent an image.]')
    } else if (msg.kind === 'voice') {
      const path = await saveMedia({ ...m, message: inner }, folder)
      try {
        const heard = await transcribe(path, inner.audioMessage?.mimetype)
        text = heard ? `[Voice note] ${heard}` : '[Voice note, but nothing could be made out.]'
      } catch (err) {
        log('transcription failed:', err.message)
        text = `[Voice note that could not be turned into text: ${err.message}. Ask them to type it.]`
      }
    } else if (msg.kind === 'video' || msg.kind === 'document') {
      const path = await saveMedia({ ...m, message: inner }, folder)
      const fileName = inner.documentMessage?.fileName || ''
      savedFiles.push({ path, name: fileName || path.split('/').at(-1) })
      notes.push(`[They sent a file${fileName ? ` named ${fileName}` : ''}.${includePaths ? ` Saved at ${path}` : ''}]`)
      const mime = mimeFor(path)
      if (includePaths && /^(image\/|application\/pdf|text\/)/.test(mime)) files.push({ path, mime })
      if (includePaths && path.toLowerCase().endsWith('.docx')) {
        const body = await docxText(path)
        if (body) notes.push(`[Text of the document:\n${body}]`)
      }
    } else if (msg.kind === 'location') {
      const loc = inner.locationMessage || inner.liveLocationMessage
      notes.push(`[Location: ${loc.degreesLatitude}, ${loc.degreesLongitude}${loc.name ? ` (${loc.name})` : ''}]`)
    } else if (msg.kind === 'contact') {
      notes.push(`[Contact card:\n${String(inner.contactMessage?.vcard || '').slice(0, 1000)}]`)
    }
  } catch (err) {
    log('media download failed:', err.message)
    notes.push('[They sent something that could not be downloaded.]')
  }

  if (msg.quoted) {
    const q = msg.quoted
    if (q.kind === 'image') {
      try {
        const path = await saveMedia({ key: { remoteJid: msg.chat, id: q.id, participant: q.participant }, message: q.message }, folder)
        files.push({ path, mime: mimeFor(path) })
      } catch { notes.push('[The image they replied to could not be downloaded.]') }
    }
    const who = q.fromBot ? 'your earlier message' : 'an earlier message'
    if (q.filename) notes.push(`[They are replying to ${who}, the file ${q.filename}]`)
    if (q.text) notes.push(`[They are replying to ${who}: ${JSON.stringify(q.text.slice(0, 3000))}]`)
  }

  return { text: [text, ...notes].filter(Boolean).join('\n'), files, savedFiles }
}
