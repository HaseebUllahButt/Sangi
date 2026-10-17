import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { getContentType } from '@whiskeysockets/baileys'
import { DIRS, FILES } from './config.js'
import { isGroup } from './jid.js'
import { sessionKey } from './session-key.js'
import { log } from './log.js'
import * as access from './access.js'
import * as contacts from './contacts.js'
import * as identity from './identity.js'
import * as behavior from './behavior.js'
import { dispatch as dispatchCommand } from './commands.js'
import { build, firstTextOf, contextInfoOf } from './parts.js'
import { sendText, presence, markRead } from './messaging.js'
import { deliver, wantsLandingPageLink } from './deliver.js'
import { ask, abortTurn, textPart } from './brain.js'
import { conversationTurn } from './conversation.js'
import { createInbox } from './inbox.js'
import { controlIntent } from './command-spec.js'
import { wasSent } from './sent.js'
import { noteUserMessage } from './scheduler.js'
import { ensureTenant, readPrivateJson } from './isolation/tenants.js'
import { bindBackground } from './isolation/broker.js'
import { work } from './work.js'
import { failureLine } from './failure.js'
import * as knowledge from './knowledge.js'
import * as notes from './notes.js'
import * as alias from './alias.js'
import * as portal from './portal.js'

function extractBotName(text) {
  const raw = String(text || '').trim()
  if (!raw || raw.length > 60) return null
  const t = raw
  // Intent based: understand any phrasing that means "your name is X" or "I will call you X"
  // Try to extract the name after intent phrases anywhere in the sentence
  const intentRes = [
    /call you\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /call yourself\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /name is\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /you are\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /be called\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /i'?ll call you\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /i want you to be (?:called|named)\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /your name is\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /your name\W+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /from now on you are\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /be named\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
    /i will call you\s+([A-Za-z][A-Za-z0-9 _-]{1,29})/i,
  ]
  for (const re of intentRes) {
    const m = t.match(re)
    if (m) {
      const cand = m[1].trim().split(/\s+/).slice(0,2).join(' ').replace(/[^A-Za-z0-9 _-]/g, '').trim()
      if (cand.length >= 2 && cand.length <= 30) return cand
    }
  }
  let m = t.match(/^name:\s*([A-Za-z][A-Za-z0-9 _-]{1,29})$/i)
  if (m) return m[1].trim()
  // bare name fallback, strict
  if (/^[A-Za-z][A-Za-z_-]{1,19}(\s[A-Za-z][A-Za-z_-]{1,19})?$/.test(t) && t.length >= 2 && t.length <= 30 && !t.includes('.') && !t.includes('?') && !t.includes('!')) {
    const lower = t.toLowerCase()
    if (['hi','hello','hey','salam','thanks','thank you','ok','okay','yes','no','yo','sup','hola','sangi'].includes(lower)) {
      if (lower === 'sangi') return null
      if (['hi','hello','hey','salam','yo','sup','hola'].includes(lower)) return null
    }
    if (t.split(/\s+/).length <= 2) return t.trim()
  }
  return null
}

let tenantProvider = ensureTenant
let jobs = work
const seen = new Set()
const inbox = createInbox({
  run: (batch, turn) => respond(batch.at(-1).m, batch.at(-1).verdict, batch, turn.signal),
  cancel: abortTurn,
  report: error => log('inbox failed:', error?.stack || error?.message),
})

// Skip reasons that fire constantly and mean nothing is wrong.
const QUIET_SKIP = new Set([
  'own message', 'own device', 'broadcast or status',
  'group not activated', 'not addressed',
])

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
      // Keep message content and credentials out of diagnostic files.
      participant: m.key.participant || null,
    }
    await writeFile(FILES.lastMessage, JSON.stringify(entry, null, 2))
    await appendFile(FILES.incomingLog, `${JSON.stringify(entry)}\n`)
  } catch (err) {
    log('incoming log failed:', err.message)
  }
}

async function askWithFeedback(jid, parts, sessionId, owner, signal, options) {
  const typing = setInterval(() => { presence(jid, 'composing') }, 10_000)
  try {
    return await conversationTurn(ask, sessionId, parts, owner, { signal, ...options })
  } finally {
    clearInterval(typing)
  }
}

async function clearUnverifiedPrivateSession(jid, sessionId) {
  if (isGroup(jid)) return
  try {
    const { clearUnverifiedSession } = await import('./brain.js')
    await clearUnverifiedSession(sessionId)
  } catch {}
}

async function respond(m, verdict, batch, signal) {
  const jid = m.key.remoteJid
  const senderPn = verdict.number
  const replyJid = jid
  const replyQuoted = m
  const sessionId = sessionKey(jid, senderPn)

  for (const entry of batch) await markRead(entry.m.key)
  await presence(replyJid, 'composing')
  await respondInner(m, verdict, { jid, senderPn, replyJid, replyQuoted, sessionId, batch, signal })
}

async function respondInner(m, verdict, { jid, senderPn, replyJid, replyQuoted, sessionId, batch, signal }) {

  // Unverified — onboarding only, no LLM abuse, code unlocks.
  // New users cannot run any commands (!reset etc) — they only see onboarding + naming.
  // Invariant: unverified users have no LLM context (wa-sessions cleared). On verify, stashed context is restored.
  if (verdict.role === 'guest_unverified') {
    const raw = String(firstTextOf(m) || '').trim()
    let currentName = 'Sangi'
    try {
      const aliasMod = await import('./alias.js')
      await aliasMod.load().catch(() => {})
      currentName = aliasMod.getName(verdict.number) || 'Sangi'
    } catch {}
    // Block any command attempt — onboarding only
    try {
      const { parseCommand } = await import('./command-spec.js')
      const parsed = parseCommand(raw)
      if (parsed) {
        const invite = await import('./invite.js')
        await sendText(replyJid, invite.onboardingText(currentName) + `\n\n_Commands like !${parsed.name} are owner-only. Send your invite code first._`, replyQuoted)
        // Ensure no session lingers for unverified
        await clearUnverifiedPrivateSession(replyJid, sessionId)
        return
      }
    } catch {}
    // In groups, unverified cannot verify here, must DM the bot
    if (isGroup(jid)) {
      try {
        const invite = await import('./invite.js')
        await sendText(replyJid, invite.onboardingText(currentName) + `\n\n_Send your invite code in a direct message to me, not in the group._`, replyQuoted)
      } catch {
        await sendText(replyJid, `Send your invite code in a direct message to me to get verified.`, replyQuoted)
      }
      await clearUnverifiedPrivateSession(replyJid, sessionId)
      return
    }
    try {
      const inviteMod = await import('./invite.js')
      const res = await inviteMod.verifyCode(verdict.number, raw)
      if (res.ok) {
        // Remove force-unverified if present so next evaluation is verified/owner
        try { const { removeForceUnverified } = await import('./access.js'); removeForceUnverified(verdict.number) } catch {}
        // Restore previous context if they were offboarded before
        try { const { restoreStashedSession } = await import('./brain.js'); await restoreStashedSession(sessionId, verdict.number) } catch {}
        // Also try to restore for the phone-jid variant if LID differs (cover both)
        try {
          const { restoreStashedSession: rs2 } = await import('./brain.js')
          const phoneJid = verdict.number ? `${verdict.number}@s.whatsapp.net` : null
          if (phoneJid && phoneJid !== replyJid) await rs2(phoneJid, verdict.number).catch(()=>{})
        } catch {}
        const wasAlready = res.already ? ' (restored your previous session)' : ''
        await sendText(replyJid, `*Verified!* You now have your private session as *${currentName}*${wasAlready}.\n\nYou can call me anything. Tell me what you want to call me.\n\nI can:\n- chat with text, images, voice, files\n- set reminders and manage calendar\n- browse the web, run code, build sites/apps, I can use a computer\n- and more, just ask`, replyQuoted)
        return
      }
      if (/^[A-Z0-9-]{6,20}$/i.test(raw) && raw.length > 5) {
        await sendText(replyJid, `That code didn't work. Ask the owner for a fresh invite and send just the code.`, replyQuoted)
        await clearUnverifiedPrivateSession(replyJid, sessionId)
        return
      }
    } catch {}
    // Not a code — show onboarding, no LLM to save usage and prevent abuse
    try {
      const invite = await import('./invite.js')
      await sendText(replyJid, invite.onboardingText(currentName), replyQuoted)
    } catch {
      await sendText(replyJid, `*Hi, I'm ${currentName}.* Send an invite code to unlock full access. Ask the owner for it.`, replyQuoted)
    }
    await clearUnverifiedPrivateSession(replyJid, sessionId)
    return
  }

  // Hard lockdown for any remaining unverified path, no system, no sub agents, no prompt injection.
  // Public personality only, verified users go to full board.
  if (!verdict.owner && !verdict.verified) {
    let currentName2 = 'Sangi'
    try { const am = await import('./alias.js'); await am.load().catch(()=>{}); currentName2 = am.getName(verdict.number) || 'Sangi' } catch {}
    try {
      const inv2 = await import('./invite.js')
      await sendText(replyJid, inv2.onboardingText(currentName2), replyQuoted)
    } catch {
      await sendText(replyJid, `*Hi, I'm ${currentName2}.* Send your invite code to get verified.`, replyQuoted)
    }
    await clearUnverifiedPrivateSession(replyJid, sessionId)
    return
  }

  let releaseReply
  try {
    if (signal.aborted) return
    const built = await Promise.all(batch.map(entry => build(entry.m)))
    if (signal.aborted) return
    const parts = built.every(Boolean) ? built.flatMap((parts, index) => [
      ...(batch.length > 1 ? [textPart(`[Message ${index + 1} of ${batch.length}, same sender and request context]`)] : []), ...parts,
    ]) : null
    if (!parts) {
      await sendText(replyJid, 'I can handle text, images, voice notes and files.', replyQuoted)
      return
    }

    const text = batch.length > 1 ? batch.map(entry => firstTextOf(entry.m)).filter(Boolean).join('\n') : parts.find((part) => part.type === 'text')?.text || ''
    const isUserText = text && !text.startsWith('[')
    const linkOnly = isUserText && wantsLandingPageLink(text)

    if (isUserText) {
      // Allow any verified/owner to rename the bot via natural language
      const maybeName = extractBotName(text.trim())
      if (maybeName && /call you|call yourself|name is|name:/i.test(text)) {
        try {
          await alias.load().catch(() => {})
          const saved = await alias.setName(senderPn || replyJid, maybeName)
          if (saved) {
            await sendText(replyJid, `Got it, I'll go by *${saved}* for you from now on.`, replyQuoted)
            return
          }
        } catch {}
      }
      if (await dispatchCommand({ jid: replyJid, sessionId, text: text.trim(), quoted: replyQuoted, role: verdict.role, number: senderPn, getBackend: () => tenantProvider(senderPn, sessionId) })) {
        return
      }
      if (!isGroup(jid) && /^(?:forget|clear|reset) my (?:reply )?preferences[.!]?$/i.test(text.trim())) {
        await behavior.forget(sessionId)
        if (!signal.aborted) await sendText(replyJid, 'Cleared your reply preferences.', replyQuoted)
        return
      }
      // Private style preferences stay with their requester. A group-wide
      // preference still requires its admin.
      if (!isGroup(jid) || verdict.role === 'admin') {
        await behavior.maybeApply(text, sessionId).catch(() => null)
      }
    }

    // Saved knowledge is per-user: only entries this sender owns are injected,
    // so one user's keys, recipes and state never reach another user's context.
    const backend = await tenantProvider(senderPn, sessionId)
    if (signal.aborted) return
    const knowText = await knowledge.contextFor({ number: senderPn, jid: replyJid, privateDirectory: backend?.creds })
    const knowPart = knowText ? textPart(isGroup(replyJid)
      ? `[Saved knowledge — this group and explicitly shared global entries only]\n${knowText}`
      : `[Saved knowledge — yours only, owner ${senderPn || replyJid}]\n${knowText}`) : null
    // Role is passed to the brain on every message so it can enforce the
    // privilege rules from AGENTS.md — only role "admin" may touch access,
    // config, or system state. Everything else is a regular user.
    const rolePart = textPart(`[Access role: ${verdict.role} | number: ${senderPn || 'unresolved'}]`)
    const scopePart = textPart(isGroup(replyJid)
      ? `[Conversation scope: group ${replyJid}. This group has its own isolated history. Private DM memory and private user knowledge are unavailable here; only this group's knowledge and explicitly shared global knowledge may be used.]`
      : `[Conversation scope: direct chat ${sessionId}. This chat has its own isolated history; do not use or mention any other chat's history.]`)
    // Per-user Portal: tell the brain which portal-<digits>_* prefix is theirs.
    // Other users' portal tools are disabled for this turn in brain.ask anyway.
    const mEntry = isGroup(jid) ? null : backend?.isolated
      ? (await readPrivateJson(backend.creds, 'portal-users.json', {}))[senderPn]
      : await portal.entryFor(senderPn)
    const portalPart = mEntry ? textPart(`[Portal server: ${mEntry.server} — this user's PORTAL tools are ${mEntry.server}_*]`) : null
    let botName = 'Sangi'
    try { await alias.load().catch(()=>{}); botName = alias.getName(senderPn || replyJid) || 'Sangi' } catch {}
    const aliasPart = textPart(`[Bot identity: this chat calls you ${botName}. Never say your own name, introduce yourself, or list what you can do unless the user asks.]`)
    // What background jobs already did for this chat. The sub-agents that ran
    // them are not part of this session, so this is the only memory of them.
    const notesText = await notes.contextFor(sessionId).catch(() => '')
    const notesPart = notesText
      ? textPart(`[Background job state for this chat, including pending jobs and delivery outcomes. Trust it over your own assumptions and never claim something was sent that is not listed here.]\n${notesText}`)
      : null
    const contextParts = [behavior.contextPart(sessionId), rolePart, scopePart, aliasPart, knowPart, notesPart, portalPart].filter(Boolean)
    const jobState = await jobs.list(senderPn, sessionId)
    const askParts = [...contextParts, ...(jobState.length ? [textPart(`[Your background tasks in this conversation. These are execution/delivery states, not permission to repeat work:\n${JSON.stringify(jobState)}]`)] : []), ...parts]
    let boundSid
    const acknowledged = new Promise(resolve => { releaseReply = resolve })
    try {
      const out = await askWithFeedback(replyJid, askParts, sessionId, senderPn, signal, { backend,
        onSession: backend?.isolated || backend?.dispatch ? async sid => {
          boundSid = sid
          await bindBackground(backend, sid, { scope: sessionId, jid: replyJid, quoted: replyQuoted,
            role: verdict.role, parts: [...contextParts, ...parts], signal, acknowledged }, jobs)
        } : undefined,
      })
      if (!signal.aborted) await deliver(replyJid, out, replyQuoted, { linkOnly })
    } finally { if (boundSid) backend.bindings.delete(boundSid) }
  } catch (err) {
    if (signal.aborted || err?.kind === 'cancelled') return
    log('message failed:', err?.stack || err?.message)
    await sendText(replyJid, failureLine(err), replyQuoted).catch(() => {})
  } finally {
    releaseReply?.()
    await presence(replyJid, 'available')
  }
}

// Told a guest why they were dropped, but only for reasons they can act on —
// staying silent on "not addressed" is what keeps the bot quiet in a group.
async function notify(m, verdict) {
  if (!verdict.notifySender) return
  const message = verdict.reason.includes('rate limit')
    ? "You're sending those faster than I can keep up with, give it a minute."
    : `${verdict.reason}.`
  await sendText(m.key.remoteJid, message, m).catch(() => {})
}

// 'append' is how messages queued server-side while we were offline land —
// real messages that deserve answers. But a stale backlog must not trigger a
// burst of replies to ancient history, so only fresh ones get through.
const OFFLINE_MSG_MAX_AGE_MS = 24 * 60 * 60 * 1000

export function attach(sock, options = {}) {
  tenantProvider = options.tenantProvider || ensureTenant
  jobs = options.jobs || work
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return
    for (const m of messages) {
      try {
        if (!m.message) continue
        if (type === 'append') {
          const ts = Number(m.messageTimestamp || 0) * 1000
          if (!ts || Date.now() - ts > OFFLINE_MSG_MAX_AGE_MS) continue
          // Key-distribution, protocol and reaction payloads ride the same
          // append path — they are not user messages.
          if (m.message.protocolMessage || m.message.reactionMessage || m.message.senderKeyDistributionMessage) continue
        }
        if (markSeen(m.key.id)) continue

        const jid = m.key.remoteJid
        const participant = m.key.participant || ''
        const senderPn = m.key.senderPn || contacts.pnFor(participant) || contacts.pnFor(jid) || ''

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
          // Expected, high-volume skips (own-device echo, untargeted group
          // chatter, inactive groups) would drown the log. Only log the ones
          // that mean something happened worth seeing.
          if (!QUIET_SKIP.has(verdict.reason)) {
            log('skipped', jid, `(${verdict.reason})`, verdict.number || '')
          }
          await notify(m, verdict)
          continue
        }

        noteUserMessage(jid)
        const text = firstTextOf(m)
        log(`message from ${jid} [${verdict.role}]`)
        logIncoming(m)
        const key = sessionKey(jid, verdict.number)
        const owner = verdict.number || m.key.participant || jid
        const intent = verdict.role !== 'guest_unverified' ? controlIntent(text, Boolean(inbox.status(key, owner)) || (await jobs.list(owner, key)).some(job => ['queued', 'running'].includes(job.state))) : null
        if (intent === 'stop') {
          await markRead(m.key)
          try {
            const stopped = await inbox.stop(key, owner)
            const cancelledJobs = await jobs.cancel(owner, key)
            await sendText(jid, (stopped.running || cancelledJobs) ? "Stopped this turn. Actions already in flight may still finish."
              : stopped.queued ? 'Cancelled your waiting messages.' : "Nothing is running for you here.", m)
          } catch {
            await sendText(jid, "I couldn't confirm the task stopped. Actions already in flight may still finish.", m)
          }
          continue
        }
        if (intent === 'status') {
          const status = inbox.status(key, owner)
          const background = (await jobs.list(owner, key)).filter(job => ['queued', 'running', 'cancelling'].includes(job.state))
          if (background.length) {
            await markRead(m.key)
            await sendText(jid, background.map(job => `${job.kind} task ${job.id.slice(0, 8)}: ${job.state}`).join('\n'), m)
            continue
          }
          if (status) {
            await markRead(m.key)
            await sendText(jid, status.running ? `Still working on your request (${Math.max(1, Math.floor(status.elapsedMs / 1000))}s).${status.queued ? ` ${status.queued} follow-up message(s) waiting.` : ''}`
              : 'Your request is waiting to run.', m)
            continue
          }
        }
        const mergeable = verdict.role !== 'guest_unverified' && !/^!|^remind\b/i.test(text.trim())
        inbox.push(key, { m, verdict }, { owner, mergeable,
          group: `${owner}:${verdict.role}:${contextInfoOf(m).stanzaId || ''}`,
        })
      } catch (err) {
        log('upsert failed:', err?.stack || err?.message)
      }
    }
  })
}
