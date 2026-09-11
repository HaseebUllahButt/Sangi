import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { getContentType } from '@whiskeysockets/baileys'
import { DIRS, FILES } from './config.js'
import { isGroup } from './jid.js'
import { log } from './log.js'
import * as access from './access.js'
import * as contacts from './contacts.js'
import * as identity from './identity.js'
import * as references from './references.js'
import * as behavior from './behavior.js'
import { dispatch } from './commands.js'
import { build, firstTextOf, contextInfoOf, quotedImageMessage } from './parts.js'
import { sendText, presence, markRead } from './messaging.js'
import { deliver } from './deliver.js'
import { ask, deleteSession } from '../brain.js'
import { wasSent } from '../sent.js'
import { noteUserMessage, noteReply } from '../scheduler.js'

const seen = new Set()
const queues = new Map()

// One promise chain per chat, so two messages from the same person cannot
// interleave their replies.
function enqueue(chatId, fn) {
  const previous = queues.get(chatId) || Promise.resolve()
  const next = previous.then(fn).catch((err) => log('queue error for', chatId, ':', err?.stack || err?.message))
  queues.set(chatId, next.catch(() => {}))
}

function markSeen(id) {
  if (!id) return false
  if (seen.has(id)) return true
  seen.add(id)
  if (seen.size > 2000) seen.clear()
  return false
}

// Is this group message aimed at the bot? A mention, or a reply to something
// the bot said. Without this it would answer every message in the group.
function addressesBot(m) {
  if (!isGroup(m.key.remoteJid)) return true
  if (references.hasPendingImageForGroup(m)) return true
  const context = contextInfoOf(m)
  const mentioned = (context.mentionedJid || []).some((jid) => identity.isMe(jid))
  const ownParts = identity.ownUserParts()
  const textMention = [...String(firstTextOf(m)).matchAll(/@(\d+)\b/g)]
    .some(([, digits]) => ownParts.has(digits) || ownParts.has(digits.split(':')[0]))
  const repliedTo = wasSent(context.stanzaId) ||
    (Boolean(context.quotedMessage) && identity.isMe(context.participant || context.quotedParticipant))
  return mentioned || textMention || repliedTo
}

async function logIncoming(m) {
  try {
    await mkdir(DIRS.logs, { recursive: true })
    const entry = {
      ts: Date.now(),
      jid: m.key.remoteJid,
      id: m.key.id,
      type: getContentType(m.message),
      message: m.message,
    }
    await writeFile(FILES.lastMessage, JSON.stringify(entry, null, 2))
    await appendFile(FILES.incomingLog, `${JSON.stringify(entry)}\n`)
  } catch (err) {
    log('incoming log failed:', err.message)
  }
}

const HEARTBEATS = ['Still on it.', 'Working.', 'One sec.', 'Almost there.', 'Still going.', 'Hang tight.']

async function askWithFeedback(jid, parts, sessionId) {
  const typing = setInterval(() => { presence(jid, 'composing') }, 10_000)
  let beat = 0
  const beats = setInterval(() => {
    beat += 1
    if (beat <= 6) sendText(jid, HEARTBEATS[(beat - 1) % HEARTBEATS.length]).catch(() => {})
  }, 120_000)
  try {
    return await ask(sessionId, parts)
  } finally {
    clearInterval(typing)
    clearInterval(beats)
  }
}

async function respond(m, verdict) {
  const jid = m.key.remoteJid
  const senderPn = verdict.number
  const caption = m.message?.imageMessage?.caption?.trim() || ''

  if (m.message?.imageMessage && caption) references.discardPendingImageRequest(senderPn)
  const pendingImage = m.message?.imageMessage && !caption
    ? references.consumePendingImageRequest(senderPn)
    : null

  const recentReference = references.recent(m, senderPn)
  const hasCurrentReference = Boolean(m.message?.imageMessage || quotedImageMessage(m))
  const isFollowup = !hasCurrentReference && recentReference && references.looksLikeFollowup(firstTextOf(m))
  const replyJid = pendingImage?.jid || (isFollowup ? recentReference.replyJid : '') || jid
  const replyQuoted = replyJid === jid ? m : undefined
  const hasReference = hasCurrentReference || Boolean(isFollowup)
  const sessionId = hasReference ? `image-request:${replyJid}:${m.key.id}` : replyJid

  await markRead(m.key)
  await presence(replyJid, 'composing')

  try {
    const parts = await build(m, {
      pendingInstruction: pendingImage?.text || '',
      senderPn,
      reference: isFollowup ? recentReference : null,
      replyJid,
    })
    if (!parts) {
      await sendText(replyJid, 'I can handle text, images, voice notes and files.', replyQuoted)
      return
    }

    const text = parts.find((part) => part.type === 'text')?.text || ''
    const isUserText = text && !text.startsWith('[')

    if (isUserText) {
      if (await dispatch({ jid: replyJid, text: text.trim(), quoted: replyQuoted, role: verdict.role, number: senderPn })) {
        noteReply(replyJid)
        return
      }
      // Preference changes are owner-only: a guest in a group should not be
      // able to rewrite how the bot behaves for everyone.
      if (verdict.role === 'owner') {
        const confirmation = await behavior.maybeApply(text)
        if (confirmation) {
          await sendText(replyJid, confirmation, replyQuoted)
          noteReply(replyJid)
          return
        }
      }
    }

    const out = await askWithFeedback(replyJid, [behavior.contextPart(), ...parts], sessionId)
    references.rememberGenerated(replyJid, senderPn, m.key.participant, replyJid, out.files)
    await deliver(replyJid, out, replyQuoted)
    noteReply(replyJid)
  } catch (err) {
    log('message failed:', err?.stack || err?.message)
    await sendText(replyJid, `⚠️ ${err.message || 'Something went wrong.'}`, replyQuoted).catch(() => {})
  } finally {
    await presence(replyJid, 'available')
    if (hasReference) await deleteSession(sessionId).catch(() => {})
  }
}

// Told a guest why they were dropped, but only for reasons they can act on —
// staying silent on "not addressed" is what keeps the bot quiet in a group.
async function notify(m, verdict) {
  if (!verdict.notifySender) return
  const message = verdict.reason.includes('rate limit')
    ? "You're sending those faster than I can keep up with — give it a minute."
    : `${verdict.reason}.`
  await sendText(m.key.remoteJid, message, m).catch(() => {})
}

export function attach(sock) {
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const m of messages) {
      try {
        if (!m.message) continue
        if (markSeen(m.key.id)) continue

        const jid = m.key.remoteJid
        const participant = m.key.participant || ''
        const senderPn = m.key.senderPn || contacts.pnFor(participant) || contacts.pnFor(jid) || ''

        references.rememberGroupSender(jid, senderPn, participant)
        if (senderPn) {
          if (participant) contacts.remember(participant, senderPn)
          if (!isGroup(jid)) contacts.remember(jid, senderPn)
        }

        const verdict = access.evaluate({
          jid,
          fromMe: Boolean(m.key.fromMe),
          participant,
          senderPn,
          text: firstTextOf(m),
          addressed: addressesBot(m),
        })

        if (!verdict.handle) {
          // Own-device traffic is the common case and would drown the log.
          if (verdict.reason !== 'own message' && verdict.reason !== 'own device') {
            log('skipped', jid, `(${verdict.reason})`, verdict.number || '')
          }
          await notify(m, verdict)
          continue
        }

        noteUserMessage(jid)
        const text = firstTextOf(m)
        log(`message from ${jid} [${verdict.role}${verdict.number ? ' ' + verdict.number : ''}] → ${text.slice(0, 120)}`)
        references.rememberPendingImageRequest(jid, verdict.number, text)
        logIncoming(m)
        enqueue(jid, () => respond(m, verdict))
      } catch (err) {
        log('upsert failed:', err?.stack || err?.message)
      }
    }
  })
}
