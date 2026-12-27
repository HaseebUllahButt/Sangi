import { realpath, stat, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { OWNER, LIMITS } from './config.js'
import { state, save } from './state.js'
import * as routines from './routines.js'
import * as outgoing from './outgoing.js'
import * as jobs from './jobs.js'
import * as contacts from './wa/contacts.js'
import { queueMedia } from './wa/outbox.js'
import { chunk, sendText } from './wa/send.js'
import { audioRequest, findSong, toMp3 } from './youtube.js'
import { parseWhen, validRepeat, localText } from './time.js'
import { guestNumbers } from './guest-access.js'

// What the brain can ask the bot to do, through the `sangi` command
// (scripts/sangi.js -> bridge.js -> here). Each returns one plain line or a
// short list for the agent to read.

export const ownerChat = () => `${OWNER}@s.whatsapp.net`

// What a task last sent to the owner by itself, before its final answer.
let direct = { at: 0, text: '' }
export const lastDirect = () => direct

export async function createRoutine(draft) {
  const r = routines.create(draft)
  if (draft.toLabel) r.toLabel = draft.toLabel
  await save()
  return r
}

function routineById(id) {
  const r = routines.find(id)
  if (!r || r.done) throw new Error(`no scheduled item #${id}`)
  return r
}

const handlers = {
  async access({ action }) {
    if (action === 'list') return `Guest chat numbers: ${(await guestNumbers()).join(', ') || 'none'}.`
    return 'Only the owner can change guest access: send !access add|remove <number> on WhatsApp.'
  },
  // An agent reads documents and web pages, so it must never loosen these.
  async 'direct-sends'() {
    return 'Only the owner can change approvals: send !approval on|off on WhatsApp.'
  },
  async 'confirm-file'() {
    return 'Only the owner can approve a file: reply yes #<id> on WhatsApp.'
  },
  // sangi notify <text>
  async notify({ text }) {
    if (!String(text || '').trim()) throw new Error('nothing to send')
    await sendText(ownerChat(), String(text).trim())
    direct = { at: Date.now(), text: String(text).trim() }
    return 'Sent to the owner on WhatsApp.'
  },

  // sangi file <path> [caption] [--after <next step>]
  async file({ path, caption, after }) {
    const real = await realpath(String(path || '')).catch(() => '')
    if (!real) return `No file at ${path}.`
    const info = await stat(real)
    if (!info.isFile()) return 'That is not a file.'
    // WhatsApp shows a caption with the file. A very long one needs its own message.
    const words = String(caption || '').trim()
    const next = String(after || '').trim()
    if (words.length > 1000) await sendText(ownerChat(), words)
    const isCheck = Boolean(next) || /picture check|captcha|characters in this picture|six characters/i.test(words)
    const result = await queueMedia(ownerChat(), real, basename(real), {
      caption: words.length > 1000 ? '' : words,
      onQueued: isCheck ? async (messageId) => {
        const running = jobs.soleActive()
        state.pendingCheck = { messageId, taskId: running?.id || null, title: running?.title || '', after: next, at: Date.now() }
        await save()
      } : undefined,
    })
    if (result.ok) direct = { at: Date.now(), text: words }
    return result.ok ? `Sent ${basename(real)} to the owner on WhatsApp. Do not repeat the path in your answer.` : `Not sent: ${result.reason}.`
  },

  // sangi send-file <number|contact|group> <path>
  async 'send-file'({ to, path }) {
    const target = await outgoing.resolveTarget(to)
    if (target.jid === ownerChat()) throw new Error('Use file to send a file to the owner.')
    const file = await realpath(String(path || '')).catch(() => '')
    const info = file && await stat(file).catch(() => null)
    if (!info?.isFile()) throw new Error('That file is not available.')
    if (info.size > LIMITS.maxFile) throw new Error('That file is too large to send.')
    if (outgoing.room(target.jid) === 0) return `Not sent: the hourly limit for ${target.label} is reached.`
    if (state.settings.approveSends) {
      const hash = createHash('sha256').update(await readFile(file)).digest('hex')
      const item = await outgoing.ask(ownerChat(), 'file', { to: target.jid, label: target.label, path: file, hash }, `Send ${basename(file)} (${info.size} bytes) to ${target.label}.`)
      await sendText(ownerChat(), outgoing.card(item))
      return `Waiting for the owner's yes (#${item.id}). They have the question already. Do not say it was sent.`
    }
    const result = await outgoing.deliverFile(target.jid, file)
    return result.ok ? `Sent ${basename(file)} to ${target.label}.` : result.queued ? `Queued for ${target.label}; it will retry.` : `Not sent: ${result.reason}.`
  },

  // sangi mp3 <youtube link>
  async mp3({ url }) {
    if (!/^https?:\/\//.test(String(url || ''))) throw new Error('give a YouTube link')
    const { file, name } = await toMp3(String(url))
    const result = await queueMedia(ownerChat(), file, name)
    if (result.ok) direct = { at: Date.now(), text: name }
    return result.ok ? `Sent ${name} to the owner on WhatsApp. Do not repeat the path in your answer.` : `Not sent: ${result.reason}.`
  },

  // sangi song <song name or youtube link>
  async song({ query }) {
    const target = audioRequest(query) || (await findSong(query)).url
    const { file, name } = await toMp3(target)
    const result = await queueMedia(ownerChat(), file, name)
    if (result.ok) direct = { at: Date.now(), text: name }
    return result.ok ? `Sent ${name} to the owner on WhatsApp. Do not repeat the path in your answer.` : `Not sent: ${result.reason}.`
  },

  // sangi remind|task <when> [--repeat <rule>] [--to <who>] [--title <t>] <text>
  async schedule({ kind, when, repeat, to, title, text }) {
    const at = parseWhen(when)
    const rule = validRepeat(repeat)
    if (!String(text || '').trim()) throw new Error('nothing to schedule')
    const draft = { owner: OWNER, chat: ownerChat(), kind, text: String(text).trim(), title, at, repeat: rule }
    if (to) {
      const target = await outgoing.resolveTarget(to)
      if (target.jid !== ownerChat()) {
        draft.to = target.jid
        draft.toLabel = target.label
        if (state.settings.approveSends) {
          const what = kind === 'task' ? `run "${draft.text}" and send the result` : `send "${draft.text}"`
          const item = await outgoing.ask(ownerChat(), 'routine', draft, `Schedule for ${target.label}: ${what}, ${localText(at)}${rule ? `, repeats ${rule}` : ''}.`)
          await sendText(ownerChat(), outgoing.card(item))
          return `Waiting for the owner's yes (#${item.id}). They have the question already. Do not say it is scheduled.`
        }
      }
    }
    const r = await createRoutine(draft)
    return `Scheduled #${r.id}: first run ${localText(r.next)}${r.repeat ? `, repeats ${r.repeat}` : ''}.`
  },

  // sangi routines
  async routines() {
    const list = state.routines.filter((r) => !r.done)
    return list.length ? list.map(routines.describe).join('\n') : 'Nothing scheduled.'
  },

  // sangi routine <id> pause|resume|cancel|run
  async routine({ id, action }, { runNow } = {}) {
    const r = routineById(id)
    if (action === 'cancel') { routines.remove(r.id); await save(); return `Cancelled #${r.id}.` }
    if (action === 'pause') { r.active = false; r.pausedReason = 'paused'; await save(); return `Paused #${r.id}.` }
    if (action === 'resume') {
      r.active = true
      delete r.pausedReason
      if (r.next < Date.now()) r.next = Date.now() + 60_000
      await save()
      return `Resumed #${r.id}, next ${localText(r.next)}.`
    }
    if (action === 'run') {
      if (!runNow) return 'Running now is not available.'
      return `Ran #${r.id}: ${await runNow(r)}`
    }
    throw new Error('use pause, resume, cancel or run')
  },

  // sangi send <to> <text> [--more <text>]...
  async send({ to, texts }) {
    const target = await outgoing.resolveTarget(to)
    const list = (texts || []).map((t) => String(t || '').trim()).filter(Boolean)
    if (!list.length) throw new Error('nothing to send')
    if (list.flatMap((t) => chunk(t)).length > LIMITS.sendBurst) throw new Error('too many messages for one request')
    if (target.jid === ownerChat()) return 'That is the owner. Just answer normally.'
    if (outgoing.room(target.jid) === 0) return `Not sent: the hourly limit for ${target.label} is reached.`
    if (state.settings.approveSends) {
      const preview = list.map((t) => `> ${t}`).join('\n')
      const item = await outgoing.ask(ownerChat(), 'send', { to: target.jid, label: target.label, texts: list },
        `Send to ${target.label}${list.length > 1 ? ` (${list.length} messages)` : ''}:\n${preview}`)
      await sendText(ownerChat(), outgoing.card(item))
      return `Waiting for the owner's yes (#${item.id}). They have the question already. Do not repeat the message and do not say it was sent.`
    }
    const result = await outgoing.deliver(target.jid, list)
    outgoing.logSend(target.label, result)
    return result.sent === result.total ? `Sent ${result.sent} message(s) to ${target.label}.` : `Sent ${result.sent} of ${result.total} to ${target.label}; stopped because ${result.reason}.`
  },

  // sangi contacts <query>
  async contacts({ query }) {
    const hits = contacts.search(query)
    return hits.length ? hits.map((h) => `${h.name} +${h.number}`).join('\n') : 'No match.'
  },
}

export async function run(name, args, extra) {
  const fn = handlers[name]
  if (!fn) return `Unknown command "${name}".`
  try {
    return await fn(args || {}, extra)
  } catch (err) {
    return `Failed: ${err.message}`
  }
}
