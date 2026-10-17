// A short quiet window lets people text in fragments. One active run owns each
// conversation; only adjacent messages with identical authority can combine.
export function createInbox({ run, cancel = async () => {}, report = () => {},
  debounceMs = 600, maxWaitMs = 2000, maxBatch = 8, now = Date.now } = {}) {
  const chats = new Map()
  function stateFor(key) {
    if (!chats.has(key)) chats.set(key, { pending: [], active: null, timer: null, stopping: null })
    return chats.get(key)
  }
  function batchOf(state) {
    const first = state.pending[0]
    if (!first) return []
    const batch = [first]
    if (first.mergeable) {
      for (const next of state.pending.slice(1)) {
        if (!next.mergeable || next.group !== first.group || next.owner !== first.owner || batch.length >= maxBatch) break
        batch.push(next)
      }
    }
    return batch
  }
  function drain(key, state) {
    if (state.active || state.stopping) return
    clearTimeout(state.timer)
    state.timer = null
    const batch = batchOf(state)
    if (!batch.length) { chats.delete(key); return }
    const first = batch[0]
    const deadline = first.mergeable
      ? Math.min(batch.at(-1).at + debounceMs, first.at + maxWaitMs) : now()
    if (deadline > now()) {
      state.timer = setTimeout(() => drain(key, state), deadline - now())
      return
    }
    state.pending.splice(0, batch.length)
    const active = { owner: first.owner, startedAt: now(), controller: new AbortController() }
    state.active = active
    Promise.resolve().then(() => run(batch.map(entry => entry.item), {
      key, owner: active.owner, signal: active.controller.signal,
    })).catch(error => { if (!active.controller.signal.aborted) report(error) }).finally(async () => {
      if (state.stopping) await state.stopping.catch(() => {})
      if (state.active === active) state.active = null
      drain(key, state)
    })
  }
  return {
    push(key, item, { owner, group = owner, mergeable = true } = {}) {
      const state = stateFor(key)
      state.pending.push({ item, owner, group, mergeable, at: now() })
      drain(key, state)
    },
    status(key, owner) {
      const state = chats.get(key)
      if (!state) return null
      const active = state.active?.owner === owner ? state.active : null
      const queued = state.pending.filter(entry => entry.owner === owner).length
      return active || queued ? { running: Boolean(active), elapsedMs: active ? now() - active.startedAt : 0, queued } : null
    },
    async stop(key, owner) {
      const state = chats.get(key)
      if (!state) return { running: false, queued: 0 }
      const queued = state.pending.filter(entry => entry.owner === owner).length
      state.pending = state.pending.filter(entry => entry.owner !== owner)
      const active = state.active?.owner === owner ? state.active : null
      if (!active) { drain(key, state); return { running: false, queued } }
      // Hold the queue until the server confirms its abort. Otherwise that
      // abort could race the next request and stop the wrong generation.
      if (state.stopping) { await state.stopping; return { running: true, queued } }
      const stopping = (async () => cancel(key, owner))()
      state.stopping = stopping
      active.controller.abort()
      try { await stopping } finally {
        if (state.stopping === stopping) state.stopping = null
      }
      return { running: true, queued }
    },
  }
}
