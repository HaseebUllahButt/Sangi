import { state, newId, save } from './state.js'
import { conversation } from './brain.js'
import { scoped } from './log.js'

const log = scoped('jobs')
const running = new Map()
const unseenReplies = new Map()

export function recent() {
  return state.tasks.map(({ id, title }) => ({
    id, title, active: running.has(id), lastReply: unseenReplies.get(id),
  }))
}

// Keep a result until the dispatcher has seen it. A worker may finish
// another request while we wait for the routing decision.
export function markSeen(tasks) {
  for (const { id, lastReply } of tasks) {
    if (lastReply && unseenReplies.get(id) === lastReply) unseenReplies.delete(id)
  }
}

// Scheduled tasks and requests waiting for the owner's answer should not
// keep the typing indicator on.
export function responding(questions) {
  for (const job of running.values()) {
    if (!job.scheduled && !questions.some(q => q.sessionId === job.task.sessionId)) return true
  }
  return false
}

export function active() {
  return [...running.values()].map(({ task, start }) =>
    `#${task.id} ${task.title} (${Math.round((Date.now() - start) / 1000)}s)`)
}

export function stop(id) {
  const jobs = id ? [running.get(id)].filter(Boolean) : [...running.values()]
  for (const job of jobs) {
    running.delete(job.task.id)
    job.controller.abort()
  }
  return jobs.length
}

export function newTask(title) {
  return { id: newId(), title: title.replace(/\s+/g, ' ').trim().slice(0, 64) }
}

function remember(task) {
  state.tasks = [task, ...state.tasks.filter(t => t !== task)]
    .filter((t, i) => i < 16 || running.has(t.id))
  for (const id of unseenReplies.keys()) if (!state.tasks.some(t => t.id === id)) unseenReplies.delete(id)
  save().catch(err => log('cannot save task list:', err.message))
}

// Serialise only message delivery for one task. Poll the result separately,
// so neither another task nor a correction waits for the answer.
export function run(task, prepare, onPending, { scheduled = false } = {}) {
  let job = running.get(task.id)
  if (!job) {
    const controller = new AbortController()
    const chat = conversation(task, controller.signal, p => onPending(p, controller.signal))
    job = { task, scheduled, start: Date.now(), controller, chat, sent: Promise.resolve() }
    running.set(task.id, job)
  }
  if (!scheduled) remember(task)
  const { chat, controller } = job
  const prior = job.sent
  job.sent = prior.then(async () => {
    controller.signal.throwIfAborted()
    const { text, attachments } = await prepare()
    controller.signal.throwIfAborted()
    await chat.send(text, attachments)
  })
  // A failed correction must also wake the watcher of the original message.
  if (job.done) {
    job.sent.catch(err => {
      if (!controller.signal.aborted) {
        job.error = err
        controller.abort()
      }
    })
    return null
  }
  job.done = (async () => {
    try {
      for (;;) {
        const sent = job.sent
        await sent
        if (sent !== job.sent) continue
        const r = await chat.result()
        if (sent !== job.sent) continue
        if (controller.signal.aborted) return { state: 'stopped' }
        if (r.text && !scheduled) unseenReplies.set(task.id, r.text.slice(-400))
        return r
      }
    } catch (err) {
      if (job.error) throw job.error
      if (controller.signal.aborted) return { state: 'stopped' }
      controller.abort()
      throw err
    } finally {
      chat.close()
      if (running.get(task.id) === job) running.delete(task.id)
      controller.abort()
    }
  })()
  return job.done
}
