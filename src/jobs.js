import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, readdir } from 'node:fs/promises'
import { readJson, writeJson } from './store.js'

const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
export function createJobManager({ root, run, deliver, authorize = async () => true, concurrency = 2, perUserLimit = 8, report = () => {} }) {
  const records = new Map(), work = new Map(), active = new Map(), counts = new Map(), deliveries = new Map(), admissions = new Map()
  let loaded
  const file = job => join(root, `${job.id}.json`)
  const save = job => writeJson(file(job), job)
  async function load() {
    if (!loaded) loaded = (async () => {
      await mkdir(root, { recursive: true, mode: 0o700 })
      for (const name of await readdir(root)) {
        if (!/^[a-f0-9-]+\.json$/.test(name)) continue
        const job = await readJson(join(root, name), null)
        if (!job?.id || !job.owner || !job.scope) continue
        if (['queued', 'running', 'cancelling'].includes(job.state)) {
          job.state = 'interrupted'; job.updatedAt = Date.now(); job.delivery = 'pending'
          job.result = { text: 'The service restarted before this task was confirmed complete. I have not repeated it.', files: [], images: [] }
          await save(job)
        } else if (job.delivery === 'sending') {
          job.delivery = 'uncertain'
          await save(job)
        }
        records.set(job.id, job)
      }
    })()
    await loaded
  }
  const visible = (job, owner, scope) => job?.owner === owner && job.scope === scope
  function pump() {
    for (const [id, request] of work) {
      const job = records.get(id)
      if (active.has(id) || job.state !== 'queued' || (counts.get(job.owner) || 0) >= concurrency) continue
      const controller = new AbortController()
      const token = { controller, cancel: null }
      active.set(id, token); counts.set(job.owner, (counts.get(job.owner) || 0) + 1)
      Promise.resolve().then(async () => {
        if (!await authorize(job)) throw new Error('Requester access is no longer active')
        if (controller.signal.aborted) return
        job.state = 'running'; job.updatedAt = Date.now(); await save(job)
        const out = await run(job, request, { signal: controller.signal, setCancel: fn => { token.cancel = fn } })
        if (controller.signal.aborted) return
        job.state = 'completed'; job.result = out; job.delivery = 'pending'; job.updatedAt = Date.now()
        await save(job)
        await sendResult(job, request)
      }).catch(async error => {
        if (controller.signal.aborted) return
        job.state = 'failed'; job.updatedAt = Date.now(); job.errorKind = error?.kind || 'task'
        job.result = { text: error?.kind === 'partial' ? "The connection failed before this task's result was confirmed. I haven't repeated it." : 'The background task failed. No successful result was confirmed.', files: [], images: [] }
        job.delivery = 'pending'; await save(job); await sendResult(job, request)
      }).catch(report).finally(async () => {
        active.delete(id); work.delete(id)
        counts.set(job.owner, Math.max(0, (counts.get(job.owner) || 1) - 1))
        pump()
      })
    }
  }
  function sendResult(job, request) {
    if (deliveries.has(job.id)) return deliveries.get(job.id)
    request ||= work.get(job.id)
    const sending = (async () => {
      // A fast worker may finish before the dispatching chat turn. Keep its
      // completion behind that turn's reply without holding the chat queue.
      await request?.acknowledged
      if (!await authorize(job)) { job.delivery = 'withheld'; await save(job); return }
      job.delivery = 'sending'; await save(job)
      try {
        await deliver(job, job.result, request)
        // Media uses the existing durable outbox; do not claim every attachment
        // has arrived just because the result was accepted by that delivery path.
        job.delivery = 'submitted'
      } catch { job.delivery = 'uncertain' }
      await save(job)
    })().finally(() => deliveries.delete(job.id))
    deliveries.set(job.id, sending)
    return sending
  }
  async function accept({ owner, scope, tenant, kind = 'other', request, resumeId = '' }) {
    await load()
    if (!['portal', 'web', 'files', 'code', 'other'].includes(kind)) throw new Error('Invalid task kind')
    const existing = resumeId ? records.get(resumeId) : null
    if (resumeId && (!visible(existing, owner, scope) || existing.tenant !== tenant)) throw new Error('That task is not available in this conversation')
    if (existing && (!terminal.has(existing.state) || active.has(existing.id))) throw new Error('That task is already queued or running')
    if ([...records.values()].filter(job => job.owner === owner && !terminal.has(job.state)).length >= perUserLimit) throw new Error('Too many background tasks are already pending')
    const job = existing || { id: randomUUID(), owner, scope, tenant, kind, replyJid: request.jid || scope, createdAt: Date.now(), attempt: 0 }
    Object.assign(job, { state: 'queued', delivery: null, updatedAt: Date.now(), attempt: job.attempt + 1, result: null, errorKind: null })
    if (!await authorize(job)) throw new Error('Requester access is no longer active')
    records.set(job.id, job)
    await save(job)
    work.set(job.id, request)
    pump()
    return { id: job.id, state: job.state, kind: job.kind }
  }
  return {
    load,
    start(input) {
      const next = (admissions.get(input.owner) || Promise.resolve()).catch(() => {}).then(() => accept(input))
      admissions.set(input.owner, next)
      next.finally(() => { if (admissions.get(input.owner) === next) admissions.delete(input.owner) }).catch(() => {})
      return next
    },
    async list(owner, scope) {
      await load()
      const scoped = [...records.values()].filter(job => visible(job, owner, scope))
      const recent = scoped.filter(job => terminal.has(job.state)).sort((a, b) => a.updatedAt - b.updatedAt).slice(-12)
      const pending = scoped.filter(job => !terminal.has(job.state))
      return [...recent, ...pending].sort((a, b) => a.createdAt - b.createdAt).map(job => ({
        id: job.id, state: job.state, kind: job.kind, delivery: job.delivery, updatedAt: job.updatedAt,
        result: job.result?.text?.slice(0, 600) || '',
      }))
    },
    async cancel(owner, scope, id = '') {
      await load()
      const jobs = [...records.values()].filter(job => visible(job, owner, scope) && (!id || job.id === id) && !terminal.has(job.state))
      if (id && !visible(records.get(id), owner, scope)) throw new Error('That task is not available in this conversation')
      let uncertain = false
      for (const job of jobs) {
        job.state = 'cancelling'; job.updatedAt = Date.now(); await save(job)
        const token = active.get(job.id)
        token?.controller.abort()
        if (token?.cancel) {
          try { await token.cancel() } catch { uncertain = true; job.cancellation = 'uncertain' }
        }
        job.state = 'cancelled'; job.updatedAt = Date.now(); await save(job)
        if (!token) work.delete(job.id)
      }
      if (uncertain) throw new Error('Cancellation could not be confirmed; actions already in flight may still finish')
      return jobs.length
    },
    async flushNotices() {
      await load()
      for (const job of records.values()) if (job.delivery === 'pending' && job.result) await sendResult(job, null)
    },
  }
}
