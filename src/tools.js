import { realpath, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { OWNER, LIMITS } from './config.js'
import { state, save } from './state.js'
import * as routines from './routines.js'
import * as outgoing from './outgoing.js'
import * as contacts from './wa/contacts.js'
import { queueMedia } from './wa/outbox.js'
import { sendText } from './wa/send.js'
import { toMp3 } from './youtube.js'
import { parseWhen, validRepeat, localText } from './time.js'
import { setGuestAccess, guestNumbers } from './guest-access.js'

// What the brain can ask the bot to do, through the `sangi` command
// (scripts/sangi.js -> bridge.js -> here). Each returns one plain line or a
// short list for the agent to read.

export const ownerChat = () => `${OWNER}@s.whatsapp.net`

// Approval questions raised while a turn runs. chat.js shows them after the
// answer, so the owner reads the reply first and the question last.
export const cards = []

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
  async access({ action, number }) {
    if (action === 'list') return `Guest chat numbers: ${(await guestNumbers()).join(', ') || 'none'}.`
    if (!['add', 'remove'].includes(action)) throw new Error('Use access add|remove|list and a full international number.')
    await setGuestAccess(number, action === 'add')
    return `Guest access ${action === 'add' ? 'added' : 'removed'} for +${String(number).replace(/\D/g, '')}. The change is active now.`
  },
  // Owner-directed local control, never exposed to guest chats.
  async 'direct-sends'({ enabled }) {
    state.settings.approveSends = !Boolean(enabled)
    await save()
    return enabled ? 'Direct sends are enabled.' : 'Send approvals are enabled.'
  },
  async 'confirm-file'({ id }) {
    const item = outgoing.pendingIn(ownerChat()).find((entry) => entry.id === String(id))
    if (!item || item.kind !== 'file') throw new Error('No pending file send with that number.')
    const result = await outgoing.deliverFile(item.payload.to, item.payload.path)
    if (result.ok || result.queued) await outgoing.settle(item)
    return result.ok ? `Sent the file to ${item.payload.label}.` : result.queued ? `Queued for ${item.payload.label}; it will retry.` : `Not sent: ${result.reason}.`
  },
  // sangi notify <text>
  async notify({ text }) {
    if (!String(text || '').trim()) throw new Error('nothing to send')
    await sendText(ownerChat(), String(text).trim())
    return 'Sent to the owner on WhatsApp.'
  },

  // sangi file <path> [caption]
  async file({ path, caption }) {
    const real = await realpath(String(path || '')).catch(() => '')
    if (!real) return `No file at ${path}.`
    const info = await stat(real)
    if (!info.isFile()) return 'That is not a file.'
    if (caption) await sendText(ownerChat(), caption)
    const result = await queueMedia(ownerChat(), real, basename(real))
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
      const item = await outgoing.ask(ownerChat(), 'file', { to: target.jid, label: target.label, path: file }, `Send ${basename(file)} to ${target.label}.`)
      cards.push(item)
      return `Waiting for the owner's yes (#${item.id}). The bot asks them right after your answer. Do not say it was sent.`
    }
    const result = await outgoing.deliverFile(target.jid, file)
    return result.ok ? `Sent ${basename(file)} to ${target.label}.` : `Not sent: ${result.reason}.`
  },

  // sangi mp3 <youtube link>
  async mp3({ url }) {
    if (!/^https?:\/\//.test(String(url || ''))) throw new Error('give a YouTube link')
    const { file, name } = await toMp3(String(url))
    const result = await queueMedia(ownerChat(), file, name)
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
          cards.push(item)
          return `Waiting for the owner's yes (#${item.id}). The bot asks them right after your answer. Do not say it is scheduled.`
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
    if (target.jid === ownerChat()) return 'That is the owner. Just answer normally.'
    if (outgoing.room(target.jid) === 0) return `Not sent: the hourly limit for ${target.label} is reached.`
    if (state.settings.approveSends) {
      const preview = list.map((t) => `> ${t.slice(0, 500)}`).join('\n')
      const item = await outgoing.ask(ownerChat(), 'send', { to: target.jid, label: target.label, texts: list },
        `Send to ${target.label}${list.length > 1 ? ` (${list.length} messages)` : ''}:\n${preview}`)
      cards.push(item)
      return `Waiting for the owner's yes (#${item.id}). The bot asks them right after your answer. Do not repeat the message and do not say it was sent.`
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
