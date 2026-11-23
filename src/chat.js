import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { OWNER, TIMING, LIMITS } from './config.js'
import { state, save } from './state.js'
import * as outgoing from './outgoing.js'
import * as brain from './brain.js'
import * as tools from './tools.js'
import { createInbox } from './inbox.js'
import { nowText, localText } from './time.js'
import { parse, content } from './wa/incoming.js'
import { sendText, presence, markRead, react } from './wa/send.js'
import { queueMedia } from './wa/outbox.js'
import * as youtube from './youtube.js'
import { sameNumber } from './wa/jid.js'
import { mimeFor } from './wa/mime.js'
import { scoped } from './log.js'
import { receiveGuest } from './guest-loader.js'
import { isGuest } from './guest-access.js'

const log = scoped('chat')
const KEY = 'brain' // one line: everything goes to the one brain chat

// ---- helpers ----------------------------------------------------------------

const seen = new Set()
function firstTime(id) {
  if (!id || seen.has(id)) return false
  seen.add(id)
  if (seen.size > 3000) seen.delete(seen.values().next().value)
  return true
}

export const isOwner = (msg) => !msg.isGroup && Boolean(OWNER) && sameNumber(msg.number, OWNER)

const STATUS = /^\s*(!?status|still (working|there)\??|are you (done|working)\??|kya hua\??|done\??|update\??)\s*$/i
const HELP = `Just text me. Quick controls:
status - what I am doing
stop - stop it
!new - start a fresh conversation
a YouTube link - I send you the MP3
!show / !hide - show or hide my chat in the Helm sidebar (now {chat})
!approval on|off - ask before I message anyone for you (now ${'{approval}'})`

export function failureText(err) {
  const m = String(err?.message || err || '')
  if (/timeout|timed out|ran too long/i.test(m)) return 'That took too long, so I stopped it.'
  if (/not signed in|no Helm account|auth|login|401|403/i.test(m)) return `The AI account is not working: ${m.slice(0, 160)}`
  if (/limit|quota|429|402|credit|usage/i.test(m)) return 'The AI account is out of quota right now. Try again later.'
  if (/unreachable|offline|ECONNREFUSED|not in a network|Helm is not installed|restarting/i.test(m)) return `I cannot reach Helm right now: ${m.slice(0, 160)}`
  return `Something broke on my side: ${m.slice(0, 200)}`
}

async function attachmentsFor(files) {
  const out = []
  let total = 0
  const notes = []
  for (const f of files) {
    const info = await stat(f.path).catch(() => null)
    if (!info) continue
    if (total + info.size > LIMITS.maxAttachBytes) {
      notes.push(`[A file is too big to attach; it is saved on the bot's machine at ${f.path}]`)
      continue
    }
    total += info.size
    const data = (await readFile(f.path)).toString('base64')
    out.push({ mime: f.mime || mimeFor(f.path), filename: basename(f.path), name: basename(f.path), data })
  }
  return { attachments: out, notes }
}

// ---- the turn ---------------------------------------------------------------

// Approval requests from Helm waiting for the owner's yes or no.
const helmAsks = []

async function forwardPending(p) {
  helmAsks.push(p)
  const allow = (p.options || []).find((o) => o.role === 'allow' || /^allow|^yes|approve/i.test(o.id))
  const lines = [`The assistant wants to: ${p.title || 'do something that needs your ok'}`]
  if (p.detail) lines.push(String(p.detail).slice(0, 600))
  if (p.reason) lines.push(String(p.reason).slice(0, 300))
  lines.push(allow ? 'Reply *yes* to allow or *no* to refuse.' : 'Answer it in the Helm app.')
  await sendText(tools.ownerChat(), lines.join('\n\n'))
}

async function settleHelmAsk(text) {
  const p = helmAsks.at(-1)
  if (!p) return false
  const yes = /^\s*(y|yes|ok|okay|haan|han|ha|ji|sure|allow|go( ahead)?|do it)\s*[.!]*\s*$/i.test(text)
  const no = /^\s*(n|no|nope|nah|nahi|nai|mat|deny|don'?t|refuse)\s*[.!]*\s*$/i.test(text)
  if (!yes && !no) return false
  const options = p.options || []
  const pick = yes
    ? options.find((o) => o.role === 'allow') || options.find((o) => /allow|yes|approve/i.test(o.id))
    : options.find((o) => o.role === 'deny') || options.find((o) => /deny|no|reject/i.test(o.id))
  if (!pick) return false
  helmAsks.pop()
  try {
    await brain.answer(p.sessionId, p.requestId, pick.id)
    await sendText(tools.ownerChat(), yes ? 'Allowed.' : 'Refused.')
  } catch (err) {
    await sendText(tools.ownerChat(), `That question is no longer open (${err.message.slice(0, 80)}).`)
  }
  return true
}

function header(kind) {
  return `[${kind} · ${nowText()}]`
}

async function respond(key, batch, signal) {
  const chat = tools.ownerChat()
  const parts = []
  const files = []
  for (const item of batch) {
    markRead(item.msg.key)
    const body = await content(item.msg, 'owner')
    if (body.text) parts.push(body.text)
    files.push(...body.files)
  }
  if (!parts.length && !files.length) return
  const { attachments, notes } = await attachmentsFor(files)
  const text = [header('WhatsApp from the owner'), ...parts, ...notes].join('\n')

  await presence(chat, 'composing')
  const typing = setInterval(() => presence(chat, 'composing'), 8000)
  tools.cards.length = 0
  try {
    const r = await brain.ask(text, { attachments, signal, onPending: forwardPending })
    if (signal.aborted || r.state === 'stopped') return
    if (r.state === 'failed') {
      if (r.text) await sendText(chat, r.text)
      await sendText(chat, failureText(r.error || 'the assistant stopped with an error'))
    } else if (r.text) {
      await sendText(chat, r.text)
    } else if (!tools.cards.length) {
      await sendText(chat, 'Done, nothing to add.')
    }
    for (const item of tools.cards.splice(0)) await sendText(chat, outgoing.card(item))
  } catch (err) {
    if (signal.aborted) return
    log('turn failed:', err.message)
    await sendText(chat, failureText(err)).catch(() => {})
  } finally {
    clearInterval(typing)
    presence(chat, 'paused')
    // Questions only stay open while their turn runs.
    helmAsks.length = 0
  }
}

export const inbox = createInbox({
  run: async (key, batch, signal) => (batch[0].run ? batch[0].run(signal) : respond(key, batch, signal)),
  cancel: async () => brain.stop(),
  report: (err) => log('inbox error:', err?.stack || err?.message),
})

// ---- approvals for sending ----------------------------------------------------

async function settleApproval({ item, approve }) {
  const chat = tools.ownerChat()
  await outgoing.settle(item)
  if (!approve) return sendText(chat, `Dropped #${item.id}.`)
  if (item.kind === 'send') {
    const { to, label, texts } = item.payload
    const result = await outgoing.deliver(to, texts)
    outgoing.logSend(label, result)
    return sendText(chat, result.sent === result.total
      ? `Sent to ${label}.`
      : result.sent ? `Sent ${result.sent} of ${result.total} to ${label}, then stopped: ${result.reason}.` : `Not sent to ${label}: ${result.reason}.`)
  }
  if (item.kind === 'file') {
    const { to, label, path } = item.payload
    const result = await outgoing.deliverFile(to, path)
    return sendText(chat, result.ok ? `Sent the file to ${label}.` : result.queued ? `The file is queued for ${label}. I will retry sending it.` : `Not sent to ${label}: ${result.reason}.`)
  }
  if (item.kind === 'routine') {
    try {
      const r = await tools.createRoutine(item.payload)
      return sendText(chat, `Scheduled #${r.id} for ${r.toLabel || r.to}, first run ${localText(r.next)}.`)
    } catch (err) {
      return sendText(chat, `Could not schedule it: ${err.message}.`)
    }
  }
}

// ---- commands -------------------------------------------------------------------

async function command(msg) {
  const [name, ...rest] = msg.text.slice(1).trim().split(/\s+/)
  const arg = rest.join(' ').toLowerCase()
  const reply = (text) => sendText(tools.ownerChat(), text)
  switch ((name || '').toLowerCase()) {
    case 'help': return reply(HELP.replace('{approval}', state.settings.approveSends ? 'on' : 'off').replace('{chat}', brain.visible() ? 'shown' : 'hidden'))
    case 'status': return reply(await statusText())
    case 'stop': {
      const { stopped, dropped } = await inbox.stop(KEY, OWNER, { force: true })
      return reply(stopped || dropped ? 'Stopped.' : 'Nothing was running.')
    }
    case 'new': case 'reset': {
      await inbox.stop(KEY, OWNER, { force: true })
      await brain.fresh()
      return reply('Fresh start. The next message opens a new chat in Helm. What I keep in my memory file stays.')
    }
    case 'show': case 'hide': {
      const id = await brain.setVisible(name.toLowerCase() === 'show')
      if (brain.visible()) return reply(id ? 'My chat is in your Helm sidebar now: "Sangi (WhatsApp)" on the VM. You can work in it there too.' : 'Done. My next chat will show in your Helm sidebar.')
      return reply('My chat is hidden from the Helm sidebar now. It still works, and it stays under Archived.')
    }
    case 'approval': {
      if (!/^(on|off)$/.test(arg)) return reply(`Asking before I message anyone is ${state.settings.approveSends ? 'on' : 'off'}. Use !approval on or !approval off.`)
      state.settings.approveSends = arg === 'on'
      await save()
      return reply(state.settings.approveSends ? 'I will ask before I message anyone for you.' : 'I will message people without asking. The hourly limits still apply.')
    }
    default: return false
  }
}

async function statusText() {
  const s = inbox.status(KEY, OWNER)
  let line = s.busy ? `Working on it, ${s.seconds}s so far.` : 'Nothing running.'
  if (s.waiting) line += ` ${s.waiting} more message(s) waiting.`
  try {
    const b = await brain.status()
    if (b?.pending) line += ` ${b.pending} question(s) wait for your answer.`
  } catch (err) {
    line += ` (Helm did not answer: ${err.message.slice(0, 80)})`
  }
  return line
}

// ---- YouTube to MP3 --------------------------------------------------------------

// Runs beside the brain, so a download never blocks the chat.
async function sendMp3(msg, url) {
  const chat = tools.ownerChat()
  markRead(msg.key)
  await react(msg.key, '⏳')
  try {
    const { file, name } = await youtube.toMp3(url)
    const result = await queueMedia(chat, file, name)
    await react(msg.key, result.ok ? '✅' : '')
    if (!result.ok) await sendText(chat, result.queued ? 'The audio is ready but WhatsApp did not take it yet. I keep trying.' : `Could not send the audio: ${result.reason}.`)
  } catch (err) {
    log('mp3 failed:', url, err.message)
    await react(msg.key, '')
    await sendText(chat, `No audio: ${err.message}.`).catch(() => {})
  }
}

// ---- intake ---------------------------------------------------------------------

export async function onMessages({ messages, type }) {
  if (type !== 'notify' && type !== 'append') return
  for (const raw of messages || []) {
    try {
      const msg = parse(raw)
      if (!msg || msg.fromMe || !firstTime(msg.id)) continue
      if (Date.now() - msg.at > TIMING.offlineMaxAgeMs) continue
      await handle(msg)
    } catch (err) {
      log('message failed:', err.stack || err.message)
    }
  }
}

export async function handle(msg) {
  // Someone the owner had us message says stop: drop the rest at once.
  if (!isOwner(msg) && outgoing.STOP_WORDS.test(msg.text) && outgoing.stopFrom(msg.chat, msg.number)) {
    log('outgoing stopped by', msg.number || msg.chat)
    await sendText(msg.chat, 'Okay, stopped.')
    await sendText(tools.ownerChat(), `${msg.name || `+${msg.number}`} said stop, so I dropped the rest of the messages to them.`).catch(() => {})
    return
  }
  if (!isOwner(msg)) {
    if (await isGuest(msg)) await receiveGuest(msg)
    return
  }

  if (msg.text.startsWith('!') && (await command(msg)) !== false) return
  if (await settleHelmAsk(msg.text)) return
  const decided = outgoing.decision(tools.ownerChat(), msg.text)
  if (decided) return settleApproval(decided)

  const link = youtube.audioRequest(msg.text)
  if (link) {
    sendMp3(msg, link).catch((err) => log('mp3 error:', err.message))
    return
  }

  const s = inbox.status(KEY, OWNER)
  if (STATUS.test(msg.text) && (s.busy || /status/i.test(msg.text))) return sendText(tools.ownerChat(), await statusText())
  if (outgoing.STOP_WORDS.test(msg.text) && (s.busy || s.waiting)) {
    const { stopped, dropped } = await inbox.stop(KEY, OWNER, { force: true })
    if (stopped || dropped) return sendText(tools.ownerChat(), 'Stopped.')
  }

  // Show at once that the message arrived: blue ticks and "typing...".
  markRead(msg.key)
  presence(tools.ownerChat(), 'composing')
  inbox.push(KEY, { sender: OWNER, msg })
}

// ---- routines ---------------------------------------------------------------------

// Runs one scheduled item. A task goes through the same line as chat
// messages, so it never talks over a conversation in progress.
export async function runRoutine(r) {
  const toOther = r.to !== r.chat
  const send = async (text) => {
    if (!toOther) return sendText(r.to, text)
    const result = await outgoing.deliver(r.to, [text])
    if (!result.sent) throw new Error(`not delivered: ${result.reason}`)
  }
  if (r.kind === 'reminder') {
    await send(toOther ? r.text : `Reminder: ${r.text}`)
    return 'sent'
  }
  return new Promise((resolve, reject) => {
    inbox.push(KEY, {
      sender: `routine:${r.id}`,
      alone: true,
      onDrop: () => resolve('stopped before it ran'),
      run: async (signal) => {
        try {
          tools.cards.length = 0
          const prompt = [
            header(`Scheduled task #${r.id} (${r.title}${r.repeat ? `, repeats ${r.repeat}` : ''})`),
            r.text,
            toOther ? `Your answer goes to ${r.toLabel || r.to}, not to the owner. Write it for them.` : 'Your answer goes to the owner on WhatsApp.',
            'If the task says to speak up only when something matters and nothing does, answer exactly NOTHING.',
          ].join('\n')
          const res = await brain.ask(prompt, { signal, onPending: forwardPending })
          for (const item of tools.cards.splice(0)) await sendText(r.chat, outgoing.card(item))
          if (res.state === 'stopped') return resolve('stopped')
          if (res.state !== 'done') throw new Error(res.error || res.state)
          if (!res.text || /^NOTHING\.?$/.test(res.text.trim())) return resolve('nothing to report')
          await send(res.text)
          resolve('sent')
        } catch (err) {
          await sendText(r.chat, `Scheduled item #${r.id} (${r.title}) failed: ${failureText(err)}`).catch(() => {})
          reject(err)
        } finally {
          helmAsks.length = 0
        }
      },
    })
  })
}
