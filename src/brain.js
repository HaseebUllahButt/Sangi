import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { HELM, DIRS, REFUSED_WAITS_MS } from './config.js'
import { state, save, newId } from './state.js'
import * as helm from './helm.js'
import { scoped } from './log.js'

const log = scoped('brain')

// Keep the original conversation available for follow-ups. A fresh, short
// dispatcher chat never has to read the workers' tool output.
export function dispatcher() {
  if (!state.brain?.dispatcher) {
    if (state.brain?.sessionId) {
      state.tasks.push({ ...state.brain, id: newId(), title: 'Previous WhatsApp conversation' })
    }
    state.brain = { dispatcher: true }
  }
  return state.brain
}

export function visible() {
  return state.settings.showChat ?? !HELM.hide
}

// An upgrade or reset can leave an earlier WhatsApp chat in the sidebar.
// Archiving keeps its history and lets it receive follow-ups as a worker.
export async function syncSidebar() {
  const keep = visible() ? state.brain?.sessionId : null
  const { sessions } = await helm.rpc((await helm.methods()).SESSION_LIST, { archived: true })
  const chats = sessions.filter(s => s.cwd === DIRS.assistant &&
    (s.title === HELM.title || s.title?.startsWith('Sangi · ') || s.id === keep))
  await Promise.all(chats.map(s => {
    const hide = s.id !== keep
    if (Boolean(s.archived) !== hide) return helm.archive(s.id, hide)
  }))
}

export async function setVisible(show) {
  state.settings.showChat = Boolean(show)
  await save()
  const id = state.brain?.sessionId
  if (id) await helm.archive(id, !show)
  return id
}

export async function fresh() {
  const id = state.brain?.sessionId
  if (id) await helm.archive(id).catch(err => log('could not hide previous chat:', err.message))
  state.brain = null
  state.tasks = []
  await save()
}

async function readAssistant(file) {
  return (await readFile(join(DIRS.assistant, file), 'utf8').catch(() => '')).trim()
}

async function currentRules() {
  const own = await readAssistant('PRIVATE.md')
  const rules = [await readAssistant('AGENTS.md'), own].filter(Boolean).join('\n\n')
  return { own, rules, hash: createHash('sha1').update(rules).digest('hex') }
}

async function open(thread, signal) {
  const { hash } = thread.dispatcher ? await currentRules() : { hash: null }
  if (thread.sessionId) {
    try {
      const { session, last } = await helm.session(thread.sessionId)
      const sameFolder = !session?.cwd || session.cwd === DIRS.assistant
      const sameAgent = (!session?.profileId || session.profileId === HELM.account) &&
        (!HELM.model || !session?.model || session.model === HELM.model)
      const sameRules = !thread.dispatcher || !thread.rules || !hash || thread.rules === hash
      if (session && !['exited', 'deleted'].includes(session.status) && sameFolder && sameAgent && sameRules) {
        if (session.effort !== HELM.effort) {
          await helm.rpc((await helm.methods()).SESSION_EFFORT, { id: session.id, effort: HELM.effort })
        }
        return { id: session.id, last }
      }
      if (session && (!sameFolder || !sameAgent || !sameRules)) {
        await helm.archive(session.id).catch(err => log('could not hide old chat:', err.message))
      }
    } catch (err) {
      if (!/no session|session not found|unknown session/i.test(err.message)) throw err
    }
  }
  await mkdir(DIRS.assistant, { recursive: true })
  signal.throwIfAborted()
  const title = thread.dispatcher ? HELM.title : `Sangi · ${thread.title}`
  const { id } = await helm.startChat({ cwd: DIRS.assistant, ...HELM, title })
  if (!thread.dispatcher || !visible() || signal.aborted) {
    await helm.archive(id).catch(err => log('could not hide chat:', err.message))
  }
  signal.throwIfAborted()
  Object.assign(thread, { sessionId: id, account: HELM.account, startedAt: Date.now(), primed: false })
  await save()
  if (thread.dispatcher) await syncSidebar().catch(err => log('could not update sidebar:', err.message))
  return { id, last: (await helm.session(id)).last }
}

async function withMemory(thread, text) {
  // The dispatcher already has its standing instructions. Never echo
  // the entire file into the visible conversation after a rules update.
  if (thread.dispatcher && thread.primed) return text
  const { own, rules, hash } = await currentRules()
  if (!thread.primed) {
    thread.primed = true
    thread.rules = hash
    await save()
    const notes = await readAssistant('MEMORY.md')
    if (!notes && thread.dispatcher) return text
    // Codex reads AGENTS.md by itself. The owner's private rules need a way in.
    const extra = own && !thread.dispatcher ? `\n\n[Your private rules (PRIVATE.md), for this whole chat]\n${own}` : ''
    return `${text}\n\n[Your memory notes (MEMORY.md), for this whole chat]\n${notes || '(empty)'}${extra}`
  }
  if (thread.rules === hash || !rules) return text
  thread.rules = hash
  await save()
  return `${text}\n\n[Your rules (AGENTS.md) changed. These are the new rules. Follow them from now on]\n${rules}`
}

const BUSY = /overloaded|retry later/i

// Only serialize delivery to the same worker. An update can reach the agent
// while it works. One watcher follows the latest input and sends one result.
export function conversation(thread, signal, onPending) {
  let id, since, watch, deadline, last, tries = 0
  const told = new Set()
  const stop = () => {
    if (id) helm.interrupt(id).catch(err => log('interrupt failed:', err.message))
  }
  signal.addEventListener('abort', stop, { once: true })

  // The AI service turns messages away when it is busy. The agent never saw
  // such a message, so the same text and files go out again after a wait.
  const refused = (state, error) => state && BUSY.test(error || '') && tries < REFUSED_WAITS_MS.length
  async function pause() {
    const ms = REFUSED_WAITS_MS[tries++]
    log(`the AI service is busy, trying again in ${ms / 1000} sec`)
    await new Promise(resolve => setTimeout(resolve, ms))
    signal.throwIfAborted()
  }
  async function deliver(message) {
    last = message
    for (;;) {
      try {
        // On disk before the send, so a restart can find the answer again.
        const messageId = helm.newMessageId()
        if (state.tasks.includes(thread)) {
          thread.open = { message: messageId, since, at: Date.now(), ids: message.ids }
          await save()
        }
        const sent = await helm.send(id, message.text, message.attachments, message.delivery, messageId)
        if (signal.aborted) stop()
        watch = helm.watchTurn(id, sent, since)
        deadline = Date.now() + HELM.turnTimeoutMs
        return
      } catch (err) {
        if (!refused(true, err.message)) throw err
        await pause()
      }
    }
  }

  return {
    async send(text, attachments = [], ids = []) {
      if (!id) {
        const opened = await open(thread, signal)
        id = opened.id
        since = opened.last
      }
      text = await withMemory(thread, text)
      signal.throwIfAborted()
      // A correction must not replace an order that was refused a moment ago.
      const before = watch && await watch.poll(() => false).catch(() => null)
      signal.throwIfAborted()
      if (before?.refused && BUSY.test(before.error || '')) {
        await deliver({ text: `${last.text}\n\n${text}`, attachments: [...last.attachments, ...attachments], delivery: last.delivery, ids: [...last.ids, ...ids] })
      } else await deliver({ text, attachments, delivery: watch ? 'steer' : 'auto', ids })
    },
    // After a restart: follow the message that the agent already has.
    resume() {
      id = thread.sessionId
      since = thread.open.since
      last = { text: '', attachments: [], delivery: 'auto', ids: [] }
      watch = helm.watchTurn(id, thread.open.message, since)
      deadline = Date.now() + HELM.turnTimeoutMs
    },
    async result(onNote) {
      for (;;) {
        signal.throwIfAborted()
        const current = watch
        const r = await current.poll(() => !signal.aborted && current === watch)
        signal.throwIfAborted()
        if (current !== watch) continue
        for (const p of r.pending || []) {
          if (told.has(p.requestId)) continue
          told.add(p.requestId)
          await onPending({ sessionId: id, ...p })
        }
        if (r.state === 'failed' && refused(r.refused, r.error)) {
          await pause()
          // A correction can take the order along during the wait.
          if (current === watch) await deliver(last)
          continue
        }
        if (['done', 'failed', 'stopped'].includes(r.state)) {
          tries = 0
          return r
        }
        if (r.note) onNote?.(r.note)
        // Long jobs can span several timeout windows. Only actual
        // work extends the deadline, never polling or account limit updates.
        if (!thread.dispatcher && r.progress) deadline = Date.now() + HELM.turnTimeoutMs
        if (Date.now() > deadline) {
          throw new Error('it ran too long and was stopped')
        }
        await new Promise(resolve => setTimeout(resolve, HELM.pollMs))
      }
    },
    helpers: async () => thread.sessionId ? helm.helpers(thread.sessionId) : [],
    close() { signal.removeEventListener('abort', stop) },
  }
}
