import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { OWNER, TIMING, LIMITS } from './config.js'
import { state, save, newId } from './state.js'
import * as outgoing from './outgoing.js'
import * as jobs from './jobs.js'
import * as helm from './helm.js'
import { prompt, plan, casualReaction } from './dispatch.js'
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
const KEY = 'dispatch'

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
stop - stop all tasks, or stop #3 for one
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
    if (!info) {
      notes.push(`[File no longer available: ${basename(f.path)}]`)
      continue
    }
    const mime = f.mime || mimeFor(f.path)
    if (total + info.size > LIMITS.maxAttachBytes || (mime.startsWith('image/') && info.size > 8 * 1024 * 1024)) {
      notes.push(`[A file is too big to attach; it is saved on the bot's machine at ${f.path}]`)
      continue
    }
    total += info.size
    const data = (await readFile(f.path)).toString('base64')
    out.push({ mime, filename: basename(f.path), name: basename(f.path), data })
  }
  return { attachments: out, notes }
}

// ---- the turn ---------------------------------------------------------------

const helmAsks = []

async function forwardPending(p, signal) {
  if (signal.aborted) return
  const item = { ...p, id: newId() }
  helmAsks.push(item)
  signal.addEventListener('abort', () => clearAsk(item), { once: true })
  const lines = [`#${item.id} ${p.title || 'This needs your OK.'}`]
  if (p.detail) lines.push(String(p.detail).slice(0, 600))
  if (p.reason) lines.push(String(p.reason).slice(0, 300))
  lines.push(optionFor(item, true) ? `Reply *yes #${item.id}* to allow or *no #${item.id}* to refuse.` : 'Answer it in the Helm app.')
  await sendText(tools.ownerChat(), lines.join('\n\n'))
  refreshTyping()
}

function clearAsk(p) {
  const index = helmAsks.indexOf(p)
  if (index >= 0) helmAsks.splice(index, 1)
}

function optionFor(p, approve) {
  const role = approve ? 'allow' : 'deny'
  const match = approve ? /^(allow|yes|approve)/i : /^(deny|no|reject)/i
  return p.options?.find(o => o.role === role) || p.options?.find(o => match.test(o.id))
}

async function settleHelmAsk({ item, approve }, chat) {
  const option = optionFor(item, approve)
  if (!option) return sendText(tools.ownerChat(), 'Answer that one in the Helm app.')
  clearAsk(item)
  refreshTyping(chat)
  try {
    await helm.answer(item.sessionId, item.requestId, option.id)
    await sendText(tools.ownerChat(), approve ? 'Allowed.' : 'Refused.')
    refreshTyping()
  } catch (err) {
    await sendText(tools.ownerChat(), `That question is no longer open (${err.message.slice(0, 80)}).`)
  }
}

function header(kind) {
  return `[${kind} · ${nowText()}]`
}

// Chat state goes to the address WhatsApp supplied, which can be a @lid
// even when ordinary messages are delivered by phone number.
let typingChat
let typingTimer
function refreshTyping(chat = typingChat) {
  if (!chat) return
  const { busy, waiting } = inbox.status(KEY, OWNER)
  const working = busy || waiting || jobs.responding(helmAsks)
  if (typingChat && (!working || typingChat !== chat)) presence(typingChat, 'paused')
  if (!working) {
    clearInterval(typingTimer)
    typingTimer = null
    typingChat = null
    return
  }

  // A new message or an outgoing reply can clear the indicator mid-task.
  typingChat = chat
  presence(chat, 'composing')
  if (!typingTimer) {
    typingTimer = setInterval(refreshTyping, TIMING.typingRefreshMs)
    typingTimer.unref()
  }
}

// WhatsApp replies can refer to an order or the agent's answer.
const references = new Map()
function link(task, ids) {
  for (const id of ids) if (id) references.set(id, task.id)
  while (references.size > 500) references.delete(references.keys().next().value)
}

// Start downloads at intake. Routing uses captions and quote hints so a slow
// file download cannot hold up an unrelated order.
async function describe({ msg, body }, index) {
  return {
    id: index + 1, held: index < held.length || undefined, kind: msg.kind, forwarded: msg.forwarded || undefined,
    filename: msg.filename, text: msg.kind === 'voice' ? (await body).text : msg.text,
    quote: msg.quoted ? { task: references.get(msg.quoted.id), kind: msg.quoted.kind, text: msg.quoted.text.slice(0, 500) } : undefined,
  }
}

async function prepare(items) {
  const bodies = await Promise.all(items.map(i => i.body))
  const { attachments, notes } = await attachmentsFor(bodies.flatMap(b => b.files))
  const parts = bodies.map((body, n) => {
    const label = items[n].msg.forwarded ? '[Forwarded material]' : items[n - 1]?.msg.forwarded ? '[Owner]' : ''
    const files = body.files.map(f => `[File: ${basename(f.path)}]`)
    return [label, body.text, ...files].filter(Boolean).join('\n')
  })
  return { text: [header('WhatsApp from the owner'), ...parts, ...notes].join('\n'), attachments }
}

// Mark the owner's instruction once, even if it came with many forwards.
function reactionKey(items) {
  return (items.findLast(i => !i.msg.forwarded) || items.at(-1))?.msg.key
}

async function launch(task, items) {
  const chat = tools.ownerChat()
  const quoted = items.at(-1).msg.raw
  const key = reactionKey(items)
  try {
    link(task, items.map(item => item.msg.id))
    const result = jobs.run(task, () => prepare(items), forwardPending)
    if (!result) {
      // A correction joins an existing task. Its original message owns the result.
      react(key, '👍')
      return
    }
    react(key, '👀')
    const r = await result
    if (r.state === 'stopped') {
      react(key, '')
      return
    }
    if (r.text) link(task, await sendText(chat, r.text, quoted))
    if (r.state === 'failed') await sendText(chat, failureText(r.error), quoted)
    else if (!r.text) await sendText(chat, 'I got no answer for that one.', quoted)
    if (r.state !== 'done' || !r.text) react(key, '⚠️')
    else react(key, /[?؟]$/.test(r.text.trim()) ? '❓' : '✅')
  } catch (err) {
    react(key, '⚠️')
    log('task failed:', err.message)
    await sendText(chat, failureText(err), quoted).catch(() => {})
  } finally {
    refreshTyping()
  }
}

let held = []
function holdForClarification(items) {
  const old = reactionKey(held)
  const next = reactionKey(items)
  held = items
  if (old === next) return
  if (old) react(old, '')
  if (next) react(next, '❓')
}

async function dispatch(key, batch, signal) {
  const items = [...held, ...batch]
  const chat = tools.ownerChat()
  const select = ids => items.filter((_, i) => ids.includes(i + 1))
  const thread = brain.dispatcher()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('dispatch timeout')), 30_000)
  const routing = AbortSignal.any([signal, controller.signal])
  const router = brain.conversation(thread, routing, () => { throw Error('dispatcher requested a tool') })
  try {
    const tasks = jobs.recent()
    const decide = async () => {
      const messages = await Promise.all(items.map(describe))
      routing.throwIfAborted()
      // Use WhatsApp's small previews when available. The worker gets the originals.
      const previews = []
      for (const [i, { msg }] of items.entries()) {
        const bytes = msg.thumbnail
        if (!bytes || bytes.length > 128 * 1024 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) continue
        const filename = `message-${i + 1}.jpg`
        messages[i].preview = filename
        previews.push({ filename, name: filename, mime: 'image/jpeg', data: Buffer.from(bytes).toString('base64') })
      }
      await router.send(prompt(messages, tasks), previews)
      const result = await router.result()
      if (result.state !== 'done' || result.text?.trim()) return result
      // No job has started. Recover one empty response in the same chat
      // without repeating the owner's messages, images or instructions.
      await router.send('[Sangi dispatcher]\nReturn the missing decision for the previous numbered messages.')
      return router.result()
    }
    const cancelled = new Promise((_, reject) => {
      routing.addEventListener('abort', () => reject(routing.reason), { once: true })
    })
    const r = await Promise.race([decide(), cancelled])
    routing.throwIfAborted()
    if (r.state !== 'done') throw Error(r.error || r.state)
    clearTimeout(timer)
    router.close()
    let route
    try {
      route = plan(r.text, items.length, tasks)
    } catch (err) {
      log('invalid route:', err.message)
      holdForClarification(items)
      await sendText(chat, 'Which messages go together? I still have them.')
      return
    }
    jobs.markSeen(tasks)
    holdForClarification(select(route.hold))
    const previous = new Map(state.tasks.map(t => [t.id, t]))
    for (const job of route.jobs) {
      const task = job.task == null ? jobs.newTask(job.title) : previous.get(String(job.task))
      launch(task, select(job.ids))
    }
    const casual = select(route.say).at(-1)?.msg
    if (casual?.kind === 'text' && !casual.forwarded) {
      const emoji = casualReaction(casual.text, route.reaction)
      if (emoji) react(casual.key, emoji)
    }
    if (route.reply) await sendText(chat, route.reply)
  } catch (err) {
    if (signal.aborted) return
    controller.abort()
    log('dispatch failed:', err.message)
    await sendText(chat, failureText(err)).catch(() => {})
  } finally {
    clearTimeout(timer)
    router.close()
    setImmediate(refreshTyping)
  }
}

export const inbox = createInbox({
  run: dispatch,
  cancel: async () => {},
  report: err => log('inbox error:', err.message),
})

async function stop(id) {
  const n = jobs.stop(id)
  if (id) {
    refreshTyping()
    return n ? `Stopped #${id}.` : `#${id} is not running.`
  }
  const pending = held.length
  holdForClarification([])
  const { stopped, dropped } = await inbox.stop(KEY, OWNER, { force: true })
  refreshTyping()
  return n || stopped || dropped || pending ? 'Stopped.' : 'Nothing was running.'
}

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
    case 'stop': return reply(arg && !/^#?\d+$/.test(arg) ? 'Use stop or stop #3.' : await stop(arg.replace('#', '')))
    case 'new': case 'reset': {
      await stop()
      references.clear()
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

function statusText() {
  const s = inbox.status(KEY, OWNER)
  const lines = jobs.active()
  if (s.busy || s.waiting) lines.push('Reading your messages.')
  if (held.length) lines.push(`Waiting for clarification on ${held.length} message(s).`)
  if (!lines.length) lines.push('Nothing running.')
  for (const p of [...helmAsks, ...outgoing.pendingIn(tools.ownerChat())]) {
    lines.push(`#${p.id} needs your answer. ${p.title || p.summary}`)
  }
  return lines.join('\n')
}

// ---- YouTube to MP3 --------------------------------------------------------------

// Runs beside the brain, so a download never blocks the chat.
async function sendMp3(msg, url) {
  const chat = tools.ownerChat()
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
  const guests = []
  for (const raw of messages || []) {
    try {
      const msg = parse(raw)
      if (!msg || msg.fromMe || !firstTime(msg.id)) continue
      if (Date.now() - msg.at > TIMING.offlineMaxAgeMs) continue
      if (isOwner(msg) || outgoing.STOP_WORDS.test(msg.text)) await handle(msg)
      else guests.push(msg)
    } catch (err) {
      log('message failed:', err.stack || err.message)
    }
  }
  for (const msg of guests) await handle(msg).catch(err => log('guest message failed:', err.message))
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

  markRead(msg.key)
  if (!msg.forwarded && msg.kind === 'text') {
    if (msg.text.startsWith('!') && (await command(msg)) !== false) return
    const decided = outgoing.decision(tools.ownerChat(), msg.text, helmAsks)
    if (decided?.choices) return sendText(tools.ownerChat(), `Which one? ${decided.choices.join(', ')}. Reply yes or no with the number.`)
    if (decided) return helmAsks.includes(decided.item) ? settleHelmAsk(decided, msg.chat) : settleApproval(decided)

    const link = youtube.audioRequest(msg.text)
    if (link) {
      sendMp3(msg, link).catch(err => log('mp3 error:', err.message))
      return
    }
    const s = inbox.status(KEY, OWNER)
    const busy = s.busy || s.waiting || jobs.active().length || held.length
    if (STATUS.test(msg.text) && (busy || /status/i.test(msg.text))) return sendText(tools.ownerChat(), statusText())
    const target = /^stop\s+#?(\d+)$/i.exec(msg.text)
    if (target || (busy && outgoing.STOP_WORDS.test(msg.text))) return sendText(tools.ownerChat(), await stop(target?.[1]))
  }

  const body = content(msg, 'owner').catch(() => ({ text: '[Could not read this message.]', files: [] }))
  inbox.push(KEY, { sender: OWNER, msg, body, bundle: msg.forwarded || msg.kind !== 'text' })
  refreshTyping(msg.chat)
}

// ---- routines ---------------------------------------------------------------------

// Scheduled work also gets a separate agent.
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
  const text = [
    header(`Scheduled task #${r.id} (${r.title}${r.repeat ? `, repeats ${r.repeat}` : ''})`),
    r.text,
    toOther ? `Your answer goes to ${r.toLabel || r.to}, not to the owner. Write it for them.` : 'Your answer goes to the owner on WhatsApp.',
    'If the task says to speak up only when something matters and nothing does, answer exactly NOTHING.',
  ].join('\n')
  try {
    const task = jobs.newTask(r.title || 'Scheduled task')
    const res = await jobs.run(task, () => ({ text }), forwardPending, { scheduled: true })
    if (res.state === 'stopped') return 'stopped'
    if (res.state !== 'done') throw new Error(res.error || res.state)
    if (!res.text || /^NOTHING\.?$/.test(res.text.trim())) return 'nothing to report'
    await send(res.text)
    return 'sent'
  } catch (err) {
    await sendText(r.chat, `Scheduled item #${r.id} (${r.title}) failed: ${failureText(err)}`).catch(() => {})
    throw err
  } finally {
    refreshTyping()
  }
}
