import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { HELM, DIRS } from './config.js'
import { state, save } from './state.js'
import * as helm from './helm.js'
import { scoped } from './log.js'

// The assistant's brain is one long-lived Helm chat. It shows in the Helm app
// like any other chat, so the owner can also open it there. This file keeps
// that chat, sends a message into it and waits for the answer.

const log = scoped('brain')
let starting = null

async function alive(id) {
  try {
    const { session } = await helm.session(id)
    // An archived chat still works: it is only hidden from the sidebar.
    return Boolean(session) && !['exited', 'deleted'].includes(session.status)
  } catch (err) {
    if (/no session|not found|unknown/i.test(err.message)) return false
    throw err
  }
}

export async function chatId() {
  if (starting) return starting
  starting = (async () => {
    const id = state.brain?.sessionId
    if (id && await alive(id)) return id
    await mkdir(DIRS.assistant, { recursive: true })
    const session = await helm.startChat({
      cwd: DIRS.assistant, account: HELM.account, model: HELM.model, effort: HELM.effort, mode: HELM.mode, title: HELM.title,
    })
    if (!visible()) await helm.archive(session.id).catch((err) => log('could not hide the chat:', err.message))
    state.brain = { sessionId: session.id, account: HELM.account, startedAt: Date.now(), primed: false }
    await save()
    log('started brain chat', session.id, 'on account', HELM.account)
    return session.id
  })()
  try { return await starting } finally { starting = null }
}

// Shows the brain chat in the Helm sidebar or hides it (it stays under
// Archived and keeps working). The owner's choice (!show / !hide) wins over
// the HELM_HIDE setting, and new chats follow it too.
export function visible() {
  return state.settings.showChat ?? !HELM.hide
}

export async function setVisible(show) {
  state.settings.showChat = Boolean(show)
  await save()
  const id = state.brain?.sessionId
  if (id && await alive(id)) await helm.archive(id, !show)
  return id
}

// Forget the chat: the next message starts a fresh one. The old chat stays in
// Helm for reading.
export async function fresh() {
  state.brain = null
  await save()
}

// Sends one message and waits for the whole answer.
//   onPending(request) is called once for each approval the agent asks for.
//   signal stops the turn in Helm when aborted.
// The first message of a chat carries the memory notes, so the agent does
// not spend a step reading the file before it can answer. The agent reads
// AGENTS.md only when its chat starts, so when the rules change later, the
// next message carries the new rules.
async function withMemory(text) {
  if (!state.brain) return text
  const rules = (await readFile(join(DIRS.assistant, 'AGENTS.md'), 'utf8').catch(() => '')).trim()
  const hash = createHash('sha1').update(rules).digest('hex')
  if (state.brain.primed === false) {
    state.brain.primed = true
    state.brain.rules = hash
    await save()
    const notes = (await readFile(join(DIRS.assistant, 'MEMORY.md'), 'utf8').catch(() => '')).trim()
    return `${text}\n\n[Your memory notes (MEMORY.md), for this whole chat]\n${notes || '(empty)'}`
  }
  if (state.brain.rules === hash || !rules) return text
  state.brain.rules = hash
  await save()
  return `${text}\n\n[Your rules (AGENTS.md) changed. These are the new rules. Follow them from now on]\n${rules}`
}

export async function ask(text, { attachments = [], signal, onPending = () => {} } = {}) {
  if (signal?.aborted) return { state: 'stopped', text: '' }
  const id = await chatId()
  if (signal?.aborted) return { state: 'stopped', text: '' }
  text = await withMemory(text)
  const { last } = await helm.session(id)
  if (signal?.aborted) return { state: 'stopped', text: '' }
  const messageId = await helm.send(id, text, attachments)
  const watch = helm.watchTurn(id, messageId, last)
  const told = new Set()
  const deadline = Date.now() + HELM.turnTimeoutMs
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    helm.interrupt(id).catch((err) => log('interrupt failed:', err.message))
  }
  signal?.addEventListener('abort', stop, { once: true })
  try {
    if (signal?.aborted) { stop(); return { state: 'stopped', text: '' } }
    for (;;) {
      const r = await watch.poll()
      for (const p of r.pending || []) {
        if (told.has(p.requestId)) continue
        told.add(p.requestId)
        await onPending({ sessionId: id, ...p })
      }
      if (['done', 'failed', 'stopped'].includes(r.state)) return r
      if (signal?.aborted) return { ...r, state: 'stopped' }
      if (Date.now() > deadline) {
        stop()
        return { ...r, state: 'failed', error: 'it ran too long and was stopped' }
      }
      await new Promise((resolve) => setTimeout(resolve, HELM.pollMs))
    }
  } finally {
    signal?.removeEventListener('abort', stop)
  }
}

export async function stop() {
  const id = state.brain?.sessionId
  if (id) await helm.interrupt(id)
}

export async function status() {
  const id = state.brain?.sessionId
  if (!id) return null
  const { session, pending } = await helm.session(id)
  return { id, status: session?.status, model: session?.model, pending: pending.length }
}

export async function answer(sessionId, requestId, option) {
  return helm.answer(sessionId, requestId, option)
}
