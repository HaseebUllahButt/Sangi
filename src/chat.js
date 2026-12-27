import { OWNER, TIMING } from './config.js'
import { state, save, newId } from './state.js'
import * as outgoing from './outgoing.js'
import * as jobs from './jobs.js'
import * as helm from './helm.js'
import { prompt, plan, casualReaction } from './dispatch.js'
import * as brain from './brain.js'
import * as recent from './recent.js'
import * as journal from './journal.js'
import { reply } from './replies.js'
import { attachmentsFor } from './attachments.js'
import * as tools from './tools.js'
import { createInbox } from './inbox.js'
import { nowText, localText } from './time.js'
import { parse, content } from './wa/incoming.js'
import { sendText, sendMsg, presence, markRead, react } from './wa/send.js'
import { queueMedia } from './wa/outbox.js'
import * as youtube from './youtube.js'
import { digitsOf } from './wa/jid.js'
import { scoped } from './log.js'
import { receiveGuest } from './guest-loader.js'
import { isGuest, guestNumbers, setGuestAccess } from './guest-access.js'

const log = scoped('chat')
const KEY = 'dispatch'

// ---- helpers ----------------------------------------------------------------

const seen = new Set()
function firstTime(msg) {
  // Owner messages have effects, so their ids survive a restart.
  if (isOwner(msg)) return journal.claim(msg)
  if (!msg.id || seen.has(msg.id)) return false
  seen.add(msg.id)
  if (seen.size > 3000) seen.delete(seen.values().next().value)
  return true
}

// The full number must match. A shared ending is not enough.
export const isOwner = (msg) => !msg.isGroup && OWNER.length >= 10 && digitsOf(msg.number) === OWNER

// "done" without a question mark is an answer from the owner, never a question.
export const STATUS = /^\s*(!?status|still (working|there)|are you (done|working)|(any )?updates?|what'?s (up|happening)|what is (up|happening)|kya (hua|bana|scene)|(done|ho ?gaya|hello)\s*[?؟]+|[?؟]+)\s*[?؟!.]*\s*$/i
const HELP = `Just text me. Quick controls:
status - what I am doing
stop - stop all tasks, or stop #3 for one
!new - start a fresh conversation
a YouTube link - I send you the MP3
!show / !hide - show or hide my chat in the Helm sidebar (now {chat})
!approval on|off - ask before I message anyone for you (now ${'{approval}'})
!access list|add|remove <number> - choose who else can chat with me`

export function failureText(err) {
  const m = String(err?.message || err || '')
  if (/overloaded|retry later/i.test(m)) return 'The AI service is too busy. I tried for over a minute. Please send that again in a bit.'
  if (/timeout|timed out|ran too long/i.test(m)) return 'That took too long, so I stopped it.'
  if (/not signed in|no Helm account|auth|login|401|403/i.test(m)) return `The AI account is not working: ${m.slice(0, 160)}`
  if (/limit|quota|429|402|credit|usage/i.test(m)) return 'The AI account is out of quota right now. Try again later.'
  if (/unreachable|offline|ECONNREFUSED|not in a network|Helm is not installed|restarting/i.test(m)) return `I cannot reach Helm right now: ${m.slice(0, 160)}`
  return `Something broke on my side: ${m.slice(0, 200)}`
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

function activeCheck() {
  const p = state.pendingCheck
  if (!p) return null
  if (Date.now() - (p.at || 0) >= 2 * 60 * 60_000) {
    state.pendingCheck = null
    save().catch(err => log('cannot clear expired picture check:', err.message))
    return null
  }
  return p
}

// Start downloads at intake. Routing uses captions and quote hints so a slow
// file download cannot hold up an unrelated order.
async function describe({ msg, body }, index) {
  const check = activeCheck()
  const heldCount = activeHeld().length
  const quotedTask = msg.quoted && (references.get(msg.quoted.id) || (check?.messageId === msg.quoted.id ? check.taskId : undefined))
  return {
    id: index + 1, held: index < heldCount || undefined, kind: msg.kind, forwarded: msg.forwarded || undefined,
    filename: msg.filename, text: msg.kind === 'voice' ? (await body).text : msg.text,
    quote: msg.quoted ? { task: quotedTask, kind: msg.quoted.kind, text: (msg.quoted.text || msg.quoted.filename || '').slice(0, 500) } : undefined,
  }
}

// What a message looks like in the recent chat. The text of a forward is source
// material for one task only, so other tasks just see that it came.
function noteOwner({ msg }, text) {
  const file = !['text', 'voice'].includes(msg.kind) && `[${msg.filename || msg.kind}]`
  recent.note('owner', [msg.forwarded && '[Forwarded message]', file, !msg.forwarded && text].filter(Boolean).join(' '), msg.id)
}

const journalIds = items => items.map(i => journal.keyOf(i.msg))
// The owner has the answer. Nothing has to wait until this is on disk.
const forget = items => journal.clear(journalIds(items)).catch(err => log('cannot save the journal:', err.message))

// `batch` holds every message of this decision. An order that came at the same
// moment belongs to another task, so it is left out of the background.
async function prepare(items, task, batch, pendingAfter = '') {
  const bodies = await Promise.all(items.map(i => i.body))
  const { attachments, notes } = await attachmentsFor(bodies.flatMap(b => b.files))
  const parts = bodies.map((body, n) => {
    const label = items[n].msg.forwarded ? '[Forwarded material]' : items[n - 1]?.msg.forwarded ? '[Owner]' : ''
    const files = body.files.map(f => `[File: ${f.path}]`)
    return [label, body.text, ...files].filter(Boolean).join('\n')
  })
  const chat = recent.lines({ skip: batch, since: task.contextAt })
  task.contextAt = Date.now()
  const background = chat.length ? ['', '[Recent WhatsApp chat, oldest first. Background only: it shows what "this", "it" or "more" means. Old orders in it are not new orders.]', ...chat] : []
  const follow = pendingAfter ? [`[Pending request to continue after the picture check: ${pendingAfter}]`] : []
  const ids = journalIds(items)
  return {
    text: [header('WhatsApp from the owner'), ...parts, ...follow, ...notes, ...background].join('\n'),
    attachments, ids, accepted: () => journal.clear(ids),
  }
}

// Mark the owner's instruction once, even if it came with many forwards.
function reactionKey(items) {
  return (items.findLast(i => !i.msg.forwarded) || items.at(-1))?.msg.key
}

// One quiet line that shows what a slow task does now. Later steps change the
// same message. The answer is a new message, so the phone still notifies.
export function liveLine(chat, task) {
  let key, shown = '', next = '', timer, start = Date.now(), at = 0, born = 0, queue = Promise.resolve()
  const flush = () => {
    timer = null
    if (next === shown) return
    const text = shown = next
    at = Date.now()
    queue = queue.then(async () => {
      const edit = key && Date.now() - born < TIMING.liveEditMs ? key : null
      const res = await sendMsg(chat, { text: `_${text}_`, ...(edit ? { edit } : {}) })
      if (!edit) {
        key = res?.key
        born = Date.now()
        link(task, [key?.id])
      }
      refreshTyping()
    }).catch(err => log('progress line failed:', err.message))
  }
  return {
    note(text) {
      const line = text.replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim()
      next = line.length > 160 ? `${line.slice(0, 157).trimEnd()}...` : line
      if (timer || !next || next === shown) return
      timer = setTimeout(flush, Math.max(0, Math.max(start + TIMING.liveAfterMs, at + TIMING.liveEveryMs) - Date.now()))
      timer.unref?.()
    },
    // Call before an answer goes out, so an old line never lands after it.
    async end() {
      clearTimeout(timer)
      timer = null
      let limit
      await Promise.race([queue, new Promise(resolve => { limit = setTimeout(resolve, 3000) })])
      clearTimeout(limit)
      key = null
      shown = next = ''
      start = Date.now()
      at = 0
    },
  }
}

// How a task that the owner started talks to WhatsApp while it runs.
function voice(chat, task) {
  const live = liveLine(chat, task)
  return {
    live,
    options: {
      onNote: live.note,
      onUpdate: async text => { await live.end(); link(task, await reply(text)) },
      onWait: async () => { await live.end(); refreshTyping() },
      sentSince: at => tools.lastDirect().at >= at,
    },
  }
}

async function settle(task) {
  task.open = null
  task.reaction = null
  await save()
}

// Give the owner the result of a task and close it.
async function report(task, r, key, quoted) {
  if (r.state === 'stopped') return react(key, '')
  if (r.text) link(task, await reply(r.text, quoted))
  if (r.state === 'failed') await reply(failureText(r.error), quoted)
  else if (!r.text && !r.told) await reply('I got no answer for that one.', quoted)
  if (r.state !== 'done' || !(r.text || r.told)) react(key, '⚠️')
  else react(key, /[?؟]$/.test((r.text || tools.lastDirect().text).trim()) ? '❓' : '✅')
}

async function launch(task, items, batch, pendingAfter = '') {
  const quoted = items.at(-1).msg.raw
  const key = reactionKey(items)
  const { live, options } = voice(tools.ownerChat(), task)
  link(task, items.map(item => item.msg.id))
  const result = jobs.run(task, () => prepare(items, task, batch, pendingAfter), forwardPending, options)
  if (!result) {
    // A correction joins an existing task. Its original message owns the result.
    react(key, '👍')
    return
  }
  task.reaction = key
  react(key, '👀')
  try {
    const r = await result
    await live.end()
    await report(task, r, key, quoted)
  } catch (err) {
    await live.end()
    react(key, '⚠️')
    log('task failed:', err.message)
    await reply(failureText(err), quoted)
  } finally {
    // Typing stops with the answer. Saving can take a moment longer.
    refreshTyping()
    await settle(task)
  }
}

// ---- after a restart --------------------------------------------------------

// Agents run in Helm and keep working while the bot restarts. Follow each open
// answer and each helper again, so the owner still gets the result.
async function resumeTask(task, since) {
  const open = task.open?.message ? task.open : null
  if (open && !await helm.received(task.sessionId, open.message, open.since)) {
    // The agent never got it. The journal still has the owner's messages.
    const kept = (open.ids || []).filter(id => state.ownerInbox[id])
    await settle(task)
    if (kept.length) await recoverOwnerInbox(kept)
    else await reply(`I restarted before I could start "${task.title}". Please send it again.`)
    return
  }
  if (open) await journal.clear(open.ids || [])
  else if (!await jobs.unfinished(task, since)) return
  log(`following #${task.id} again after a restart`)
  const { live, options } = voice(tools.ownerChat(), task)
  const r = await jobs.run(task, null, forwardPending, { since: open?.at || since, ...options }).finally(live.end)
  if (open) await report(task, r, task.reaction)
  else if (r?.text) link(task, await reply(r.text))
  else if (r?.state === 'failed') await reply(`${task.title}: ${failureText(r.error)}`)
  await settle(task)
}

let resumed = false
export async function resumeTasks(since = Date.now() - TIMING.helperPickupMs) {
  if (resumed) return
  resumed = true
  await Promise.all([...state.tasks].map(async task => {
    try {
      await resumeTask(task, since)
    } catch (err) {
      log(`could not follow #${task.id}:`, err.message)
      await reply(`${task.title}: ${failureText(err)}`)
      await settle(task)
    } finally {
      refreshTyping()
    }
  }))
}

// Repeat owner messages that no agent had. Anything that had started may have
// had an effect already, so only say so.
export async function recoverOwnerInbox(keys = Object.keys(state.ownerInbox)) {
  // resumeTask decides about messages that an agent may have.
  keys = keys.filter(key => !state.tasks.some(t => t.open?.ids?.includes(key)))
  const { messages, unsafe } = await journal.recover(keys)
  for (const msg of messages) accept(msg)
  if (unsafe) await reply(`I restarted with ${unsafe} interrupted request${unsafe > 1 ? 's' : ''}. I did not repeat ${unsafe > 1 ? 'them' : 'it'}, because part of the work may be done. Send it again if you still need it.`)
}

// ---- dispatch ---------------------------------------------------------------

const HELD_MAX_AGE_MS = 60 * 60_000
let held = []
let heldAt = 0
function holdForClarification(items) {
  const old = reactionKey(held)
  const next = reactionKey(items)
  held = items
  heldAt = items.length ? Date.now() : 0
  if (old === next) return
  if (old) react(old, '')
  if (next) react(next, '❓')
}

function activeHeld() {
  if (!held.length) return held
  if (Date.now() - heldAt >= HELD_MAX_AGE_MS) {
    const expired = journalIds(held)
    holdForClarification([])
    journal.clear(expired).catch(err => log('cannot save the journal:', err.message))
  }
  return held
}

async function dispatch(key, batch, signal) {
  const items = [...activeHeld(), ...batch]
  const chat = tools.ownerChat()
  const select = ids => items.filter((_, i) => ids.includes(i + 1))
  const thread = brain.dispatcher()
  const controller = new AbortController()
  // Use the normal conversation deadline. A cold start can take over a minute.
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
      const said = recent.lines({ skip: items.map(i => i.msg.id), since: thread.contextAt, max: 10 })
      items.forEach((item, i) => noteOwner(item, messages[i].text))
      await router.send(prompt(messages, tasks, said, activeCheck()), previews)
      thread.contextAt = Date.now()
      for (let attempt = 0; ; attempt++) {
        const result = await router.result()
        routing.throwIfAborted()
        if (result.state !== 'done') throw Error(result.error || result.state)
        try {
          return plan(result.text, items.length, tasks)
        } catch (err) {
          if (attempt > 0) {
            log('invalid route after retry:', err.message)
            return null
          }
        }
        // No workers have started. Ask once for a corrected decision
        // without resending the owner's messages or attachments.
        await router.send('[Sangi dispatcher]\nCorrect your decision for the previous numbered messages. Use each number once. Include a reply for casual messages and newly held messages that need clarification.')
      }
    }
    const cancelled = new Promise((_, reject) => {
      routing.addEventListener('abort', () => reject(routing.reason), { once: true })
    })
    const route = await Promise.race([decide(), cancelled])
    routing.throwIfAborted()
    router.close()
    if (!route) {
      holdForClarification(items)
      await reply('Which messages go together? I still have them.')
      return
    }
    jobs.markSeen(tasks)
    holdForClarification(select(route.hold))
    const pending = activeCheck()
    const previous = new Map(state.tasks.map(t => [t.id, t]))
    for (const job of route.jobs) {
      const picked = select(job.ids)
      if (job.song) {
        sendSong(picked.at(-1).msg, job.song, { clearIds: journalIds(picked) }).catch(err => log('song error:', err.message))
        continue
      }
      const sameCheck = pending && pending.taskId && String(job.task) === String(pending.taskId)
      const repliesToCheck = pending && picked.some(i => i.msg.quoted?.id === pending.messageId || /^[A-Za-z0-9]{4,10}$/.test(String(i.msg.text || '').trim()))
      const checkJob = pending && (sameCheck || (job.task == null && (repliesToCheck || /picture|captcha|lms|continue|check/i.test(job.title || ''))))
      const after = checkJob ? (pending.after || (job.task == null ? pending.title : '')) : ''
      if (checkJob) {
        state.pendingCheck = null
        save().catch(err => log('cannot clear picture check:', err.message))
      }
      const task = job.task == null ? jobs.newTask(job.title) : previous.get(String(job.task))
      launch(task, picked, items.map(i => i.msg.id), after)
    }
    const casual = select(route.say).at(-1)?.msg
    if (casual?.kind === 'text' && !casual.forwarded) {
      const emoji = casualReaction(casual.text, route.reaction)
      if (emoji) react(casual.key, emoji)
    }
    if (route.reply) await reply(route.reply)
    forget(select(route.say))
  } catch (err) {
    if (!signal.aborted) {
      controller.abort()
      log('dispatch failed:', err.message)
      await reply(failureText(err))
    }
    forget(items)
  } finally {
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
  const heldIds = journalIds(held)
  holdForClarification([])
  await journal.clear(heldIds)
  const { stopped, dropped } = await inbox.stop(KEY, OWNER, { force: true })
  refreshTyping()
  return n || stopped || dropped || pending ? 'Stopped.' : 'Nothing was running.'
}

// ---- approvals for sending ----------------------------------------------------

async function settleApproval({ item, approve }) {
  const chat = tools.ownerChat()
  if (!await outgoing.settle(item)) return sendText(chat, `#${item.id} is already closed.`)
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
    const { to, label, path, hash } = item.payload
    const result = await outgoing.deliverFile(to, path, hash)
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
  const say = (text) => sendText(tools.ownerChat(), text)
  switch ((name || '').toLowerCase()) {
    case 'help': return say(HELP.replace('{approval}', state.settings.approveSends ? 'on' : 'off').replace('{chat}', brain.visible() ? 'shown' : 'hidden'))
    case 'status': return say(await statusText())
    case 'stop': return say(arg && !/^#?\d+$/.test(arg) ? 'Use stop or stop #3.' : await stop(arg.replace('#', '')))
    case 'new': case 'reset': {
      await stop()
      references.clear()
      await brain.fresh()
      return say('Fresh start. The next message opens a new chat in Helm. What I keep in my memory file stays.')
    }
    case 'show': case 'hide': {
      const id = await brain.setVisible(name.toLowerCase() === 'show')
      if (brain.visible()) return say(id ? 'My chat is in your Helm sidebar now: "Sangi (WhatsApp)" on the VM. You can work in it there too.' : 'Done. My next chat will show in your Helm sidebar.')
      return say('My chat is hidden from the Helm sidebar now. It still works, and it stays under Archived.')
    }
    case 'access': {
      const [action, ...number] = rest
      if (action === 'list') return say(`These numbers can chat with me: ${(await guestNumbers()).join(', ') || 'none'}.`)
      if (!['add', 'remove'].includes(action)) return say('Use !access list, or !access add|remove <full international number>.')
      try {
        await setGuestAccess(number.join(' '), action === 'add')
        return say(`Guest access ${action === 'add' ? 'added' : 'removed'}.`)
      } catch (err) { return say(err.message) }
    }
    case 'approval': {
      if (!/^(on|off)$/.test(arg)) return say(`Asking before I message anyone is ${state.settings.approveSends ? 'on' : 'off'}. Use !approval on or !approval off.`)
      state.settings.approveSends = arg === 'on'
      await save()
      return say(state.settings.approveSends ? 'I will ask before I message anyone for you.' : 'I will message people without asking. The hourly limits still apply.')
    }
    default: return false
  }
}

function statusText() {
  const s = inbox.status(KEY, OWNER)
  const lines = jobs.active()
  if (s.busy || s.waiting) lines.push('Reading your messages.')
  const pendingHeld = activeHeld().length
  if (pendingHeld) lines.push(`Waiting for clarification on ${pendingHeld} message(s).`)
  if (!lines.length) lines.push('Nothing running.')
  const later = state.routines.filter(r => r.active && r.kind === 'task').sort((a, b) => a.next - b.next)[0]
  if (later) lines.push(`Next: ${later.title}, ${localText(later.next)}.`)
  for (const p of [...helmAsks, ...outgoing.pendingIn(tools.ownerChat())]) {
    lines.push(`#${p.id} needs your answer. ${p.title || p.summary}`)
  }
  return lines.join('\n')
}

// ---- YouTube to MP3 --------------------------------------------------------------

// Runs beside the brain, so a download never blocks the chat.
async function sendSong(msg, input, { clearIds = [journal.keyOf(msg)], note = false } = {}) {
  const chat = tools.ownerChat()
  if (note) recent.note('owner', msg.text, msg.id)
  await react(msg.key, '⏳')
  try {
    const url = youtube.audioRequest(input) || (await youtube.findSong(input)).url
    const { file, name } = await youtube.toMp3(url)
    const result = await queueMedia(chat, file, name)
    await react(msg.key, result.ok ? '✅' : '')
    if (!result.ok) await sendText(chat, result.queued ? 'The audio is ready but WhatsApp did not take it yet. I keep trying.' : `Could not send the audio: ${result.reason}.`)
  } catch (err) {
    log('mp3 failed:', input, err.message)
    await react(msg.key, '')
    await reply(`No audio: ${err.message}.`)
  } finally {
    await journal.clear(clearIds)
  }
}

// ---- intake ---------------------------------------------------------------------

export async function onMessages({ messages, type }) {
  if (type !== 'notify' && type !== 'append') return
  const guests = []
  for (const raw of messages || []) {
    try {
      const msg = parse(raw)
      if (!msg || msg.fromMe) continue
      if (Date.now() - msg.at > (isOwner(msg) ? TIMING.ownerMaxAgeMs : TIMING.offlineMaxAgeMs)) continue
      if (!await firstTime(msg)) continue
      if (isOwner(msg)) await handle(msg).finally(() => journal.finish(msg))
      else if (outgoing.STOP_WORDS.test(msg.text)) await handle(msg)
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
    if (decided?.gone) return sendText(tools.ownerChat(), 'That question is already closed.')
    if (decided) return helmAsks.includes(decided.item) ? settleHelmAsk(decided, msg.chat) : settleApproval(decided)

    const s = inbox.status(KEY, OWNER)
    const busy = s.busy || s.waiting || jobs.active().length || activeHeld().length
    if (STATUS.test(msg.text) && (busy || /status/i.test(msg.text))) return sendText(tools.ownerChat(), statusText())
    const target = /^stop\s+#?(\d+)$/i.exec(msg.text)
    if (target || (busy && outgoing.STOP_WORDS.test(msg.text))) return sendText(tools.ownerChat(), await stop(target?.[1]))
  }

  await journal.hold(msg)
  accept(msg)
}

// A message that needs work: a YouTube link goes straight to the downloader,
// everything else to the dispatcher. Also used to repeat it after a restart.
function accept(msg) {
  const link = !msg.forwarded && msg.kind === 'text' && youtube.audioRequest(msg.text)
  if (link) {
    sendSong(msg, link, { note: true }).catch(err => log('mp3 error:', err.message))
    return
  }
  const body = content(msg, 'owner').catch(() => ({ text: '[Could not read this message.]', files: [] }))
  const media = !['text', 'voice'].includes(msg.kind)
  inbox.push(KEY, { sender: OWNER, msg, body, onDrop: () => journal.clear([journal.keyOf(msg)]), bundle: msg.forwarded || media, bare: msg.forwarded || (media && !msg.text) })
  refreshTyping(msg.chat)
}

// ---- routines ---------------------------------------------------------------------

// Scheduled work also gets a separate agent.
export async function runRoutine(r) {
  const toOther = r.to !== r.chat
  const send = async (text) => {
    // A reminder that fails is tried again by the scheduler. An answer waits here.
    if (!toOther) return r.kind === 'reminder' ? sendText(r.to, text) : reply(text)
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
    r.interrupted && 'The bot restarted during an earlier try of this task. Check first what is already done. Do not repeat sends, submissions or other completed actions.',
  ].filter(Boolean).join('\n')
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
