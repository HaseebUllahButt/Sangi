import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { HELM, DIRS } from './config.js'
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

async function open(thread, signal) {
  if (thread.sessionId) {
    try {
      const { session, last } = await helm.session(thread.sessionId)
      if (session && !['exited', 'deleted'].includes(session.status)) {
        if (session.effort !== HELM.effort) {
          await helm.rpc((await helm.methods()).SESSION_EFFORT, { id: session.id, effort: HELM.effort })
        }
        return { id: session.id, last }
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
  const read = async file => (await readFile(join(DIRS.assistant, file), 'utf8').catch(() => '')).trim()
  // The dispatcher already has its standing instructions. Never echo
  // the entire file into the visible conversation after a rules update.
  if (thread.dispatcher && thread.primed) return text
  const rules = await read('AGENTS.md')
  const hash = createHash('sha1').update(rules).digest('hex')
  if (!thread.primed) {
    thread.primed = true
    thread.rules = hash
    await save()
    const notes = await read('MEMORY.md')
    if (!notes && thread.dispatcher) return text
    return `${text}\n\n[Your memory notes (MEMORY.md), for this whole chat]\n${notes || '(empty)'}`
  }
  if (thread.rules === hash || !rules) return text
  thread.rules = hash
  await save()
  return `${text}\n\n[Your rules (AGENTS.md) changed. These are the new rules. Follow them from now on]\n${rules}`
}

// Only serialize delivery to the same worker. An update can reach the agent
// while it works. One watcher follows the latest input and sends one result.
export function conversation(thread, signal, onPending) {
  let id, since, watch, deadline
  const told = new Set()
  const stop = () => {
    if (id) helm.interrupt(id).catch(err => log('interrupt failed:', err.message))
  }
  signal.addEventListener('abort', stop, { once: true })
  return {
    async send(text, attachments = []) {
      if (!id) {
        const opened = await open(thread, signal)
        id = opened.id
        since = opened.last
      }
      text = await withMemory(thread, text)
      signal.throwIfAborted()
      const message = await helm.send(id, text, attachments, watch ? 'steer' : 'auto')
      if (signal.aborted) stop()
      watch = helm.watchTurn(id, message, since)
      deadline = Date.now() + HELM.turnTimeoutMs
    },
    async result() {
      for (;;) {
        signal.throwIfAborted()
        const current = watch
        const r = await current.poll()
        signal.throwIfAborted()
        if (current !== watch) continue
        for (const p of r.pending || []) {
          if (told.has(p.requestId)) continue
          told.add(p.requestId)
          await onPending({ sessionId: id, ...p })
        }
        if (['done', 'failed', 'stopped'].includes(r.state)) return r
        if (Date.now() > deadline) {
          stop()
          throw new Error('it ran too long and was stopped')
        }
        await new Promise(resolve => setTimeout(resolve, HELM.pollMs))
      }
    },
    close() { signal.removeEventListener('abort', stop) },
  }
}
