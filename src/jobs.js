import { state, newId, save } from './state.js'
import { conversation } from './brain.js'
import { HELM } from './config.js'
import { helpers as helpersOf } from './helm.js'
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
    if (!job.scheduled && !job.waiting && !questions.some(q => q.sessionId === job.task.sessionId)) return true
  }
  return false
}

function elapsed(ms) {
  const min = Math.floor(ms / 60_000)
  if (!min) return `${Math.round(ms / 1000)} sec`
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`
}

export function active() {
  return [...running.values()].map(({ task, start, waiting, note }) => {
    const now = note && (waiting ? `Last: ${note}` : note)
    return [`#${task.id} ${task.title}, ${elapsed(Date.now() - start)}.`, waiting && 'A helper is working on it.', now].filter(Boolean).join(' ')
  })
}

export function soleActive() {
  const list = [...running.values()].filter(j => !j.scheduled)
  return list.length === 1 ? { id: list[0].task.id, title: list[0].task.title } : null
}

export function stop(id) {
  const jobs = id ? [running.get(id)].filter(Boolean) : [...running.values()]
  for (const job of jobs) {
    running.delete(job.task.id)
    job.task.stoppedAt = Date.now()
    job.controller.abort()
  }
  if (jobs.length) save().catch(err => log('cannot save task list:', err.message))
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

// A result that the chat has not read. `since` keeps old helpers out.
function unread(h, told, since) {
  if (h.status === 'blocked') return !told.has(`${h.id}:blocked`)
  return !h.active && h.finishedAt > since && h.toldFor !== h.finishedAt && !told.has(`${h.id}:${h.finishedAt}`)
}

// After a restart: did this task leave a helper working, or a result unread?
export async function unfinished(task, since) {
  if (!task.sessionId || running.has(task.id)) return false
  since = Math.max(since, task.stoppedAt || 0)
  const list = await helpersOf(task.sessionId)
  return list.some(h => h.startedAt > (task.stoppedAt || 0) && (h.active || unread(h, new Set(), since)))
}

// The worker's turn is over, but the owner still waits for its helpers.
// Returns the helpers with news, or null when nothing is outstanding.
async function helperNews(job, sent) {
  const { chat, controller, told, since } = job
  const until = job.scheduled ? Date.now() + HELM.scheduledHelperMs : Infinity
  for (;;) {
    const list = await chat.helpers().catch(err => { log('cannot read helpers:', err.message); return null })
    if (controller.signal.aborted || job.sent !== sent) return []
    if (list) {
      // Helpers also answer each other. A helper that already reported waits
      // for the others, so such an exchange never becomes a message.
      const busy = list.some(h => h.active)
      const news = list.filter(h => unread(h, told, since) && !(busy && h.status !== 'blocked' && job.reported.has(h.id)))
      for (const h of news) job.reported.add(h.id)
      for (const h of news) told.add(`${h.id}:${h.status === 'blocked' ? 'blocked' : h.finishedAt}`)
      if (news.length) return news
      if (!list.some(h => h.active)) return null
    }
    if (Date.now() > until) return null
    if (!job.waiting) {
      job.waiting = true
      await job.onWait?.()
    }
    await new Promise(resolve => setTimeout(resolve, HELM.helperPollMs))
  }
}

function followUp(news) {
  const list = news.map(h => `- ${h.id} (${h.status}): ${String(h.title || '').slice(0, 120)}`).join('\n')
  return `[Sangi follow-up]\nThese helpers have news:\n${list}\nThe owner still waits for this. Read each result with \`helm delegate-result <id>\`. Check it and finish what is left. Then give the owner the result, or the one thing that blocks you. Do not repeat sends, submissions or other completed actions. If the owner already knows all of it, answer exactly NOTHING.`
}

// Serialise only message delivery for one task. Poll the result separately,
// so neither another task nor a correction waits for the answer.
// Without `prepare`, follow the answer that was open before a restart, or only
// pick up the helpers that this task left working.
export function run(task, prepare, onPending, { scheduled = false, onUpdate, onWait, onNote, sentSince, since = Date.now() } = {}) {
  let job = running.get(task.id)
  if (!job) {
    const controller = new AbortController()
    const chat = conversation(task, controller.signal, p => onPending(p, controller.signal))
    job = { task, scheduled, start: Date.now(), controller, chat, sent: Promise.resolve(), told: new Set(), reported: new Set(), since: Math.max(since, task.stoppedAt || 0), onWait }
    running.set(task.id, job)
  }
  if (!scheduled && prepare) remember(task)
  const rejoin = !prepare && Boolean(task.open?.message)
  if (rejoin) job.chat.resume()
  const { chat, controller } = job
  const prior = job.sent
  if (prepare) job.sent = prior.then(async () => {
    controller.signal.throwIfAborted()
    const { text, attachments, ids, accepted } = await prepare()
    controller.signal.throwIfAborted()
    // The agent has the message, or the owner hears that it failed.
    try { await chat.send(text, attachments, ids) } finally { await accepted?.() }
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
    let resumed = false, updated = false, followed = false
    const pickup = prepare || rejoin ? null : job.sent
    try {
      for (;;) {
        const sent = job.sent
        await sent
        if (sent !== job.sent) continue
        const turnAt = Date.now()
        const r = sent === pickup ? { state: 'done', text: '' } : await chat.result(note => {
          job.note = note
          onNote?.(note)
        })
        if (sent !== job.sent) continue
        if (controller.signal.aborted) return { state: 'stopped' }
        // NOTHING is right only when the owner really has the message already.
        if (!scheduled && r.state === 'done' && /^NOTHING\.?$/i.test(r.text.trim())) {
          r.text = ''
          r.told = rejoin || (followed && updated) || Boolean(sentSince?.(turnAt))
        }
        if (r.state === 'done') {
          // Say where the work stands now. The result follows when it exists.
          const wait = job.onWait
          job.onWait = async () => {
            if (r.text) {
              if (!scheduled) unseenReplies.set(task.id, r.text.slice(-400))
              await onUpdate?.(r.text)
              updated = true
              task.open = null
              await save()
            }
            await wait?.()
          }
          const news = await helperNews(job, sent)
          const waited = job.waiting
          job.waiting = false
          job.onWait = wait
          if (controller.signal.aborted) return { state: 'stopped' }
          if (sent !== job.sent) continue
          if (news) {
            followed = true
            job.sent = chat.send(followUp(news))
            continue
          }
          if (waited || sent === pickup) return { ...r, text: '', told: updated }
        }
        // A worker can end after a tool call with no final reply, or be cut off.
        // Continue in the same chat once, without replaying any owner input or files.
        if (!resumed && (r.cut || (!scheduled && r.state === 'done' && !r.text && !r.told))) {
          resumed = true
          job.sent = chat.send('[Sangi recovery] Your last turn ended without a reply. Check saved work and running jobs first. Continue the outstanding request from that point. Do not repeat sends, submissions or other completed actions. Give the owner a final answer or state the blocker.')
          continue
        }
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
