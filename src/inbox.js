import { TIMING } from './config.js'

// Collect short bursts for the dispatcher. It groups orders by meaning.
// Only routing runs in this queue. Agents run independently in jobs.js.

export function createInbox({ run, cancel, report = () => {} }) {
  const lines = new Map() // key -> line

  function line(key) {
    if (!lines.has(key)) lines.set(key, { busy: null, waiting: [], timer: null, firstAt: 0 })
    return lines.get(key)
  }

  function nextBatch(l) {
    if (!l.waiting.length) return []
    const first = l.waiting[0]
    let n = 1
    while (n < l.waiting.length && l.waiting[n].sender === first.sender && !l.waiting[n].alone && !first.alone) n++
    return l.waiting.splice(0, n)
  }

  async function pump(key) {
    const l = line(key)
    if (l.busy || !l.waiting.length) return
    clearTimeout(l.timer)
    l.timer = null
    const batch = nextBatch(l)
    const controller = new AbortController()
    l.busy = { batch, controller, startedAt: Date.now(), sender: batch[0].sender }
    try {
      await run(key, batch, controller.signal)
    } catch (err) {
      if (!controller.signal.aborted) report(err)
    } finally {
      l.busy = null
      if (l.waiting.length) schedule(key, Math.max(0, l.readyAt - Date.now()))
      else if (!l.timer) lines.delete(key)
    }
  }

  function schedule(key, delay) {
    const l = line(key)
    clearTimeout(l.timer)
    l.timer = setTimeout(() => { l.timer = null; pump(key) }, delay)
    l.timer.unref?.()
  }

  return {
    // item = { sender, alone?, ...anything the runner needs }
    push(key, item) {
      const l = line(key)
      if (!l.waiting.length) l.firstAt = Date.now()
      l.waiting.push(item)
      // Material without an order waits for the order. A typed order ends that wait.
      const quiet = item.bare ? TIMING.forwardQuietMs
        : l.waiting.some(w => w.bundle) ? TIMING.bundleQuietMs : TIMING.burstQuietMs
      const longest = l.waiting.some(w => w.bare) ? TIMING.forwardMaxWaitMs : TIMING.burstMaxWaitMs
      const now = Date.now()
      l.readyAt = item.alone ? now : Math.min(now + quiet, l.firstAt + longest)
      if (!l.busy) schedule(key, Math.max(0, l.readyAt - now))
    },

    status(key, sender) {
      const l = lines.get(key)
      if (!l?.busy) return { busy: false, waiting: l?.waiting.length || 0 }
      return {
        busy: true,
        mine: l.busy.sender === sender,
        seconds: Math.round((Date.now() - l.busy.startedAt) / 1000),
        waiting: l.waiting.length,
      }
    },

    // Stops this sender's running request and drops their waiting messages.
    // Another person's work in the same group is left alone (unless force).
    async stop(key, sender, { force = false } = {}) {
      const l = lines.get(key)
      if (!l) return { stopped: false, dropped: 0 }
      const drop = l.waiting.filter((w) => force || w.sender === sender)
      l.waiting = l.waiting.filter((w) => !drop.includes(w))
      const dropped = drop.length
      let stopped = false
      if (l.busy && (force || l.busy.sender === sender)) {
        l.busy.controller.abort()
        stopped = true
        await cancel(key).catch(() => {})
      }
      await Promise.all(drop.map((w) => w.onDrop?.()))
      return { stopped, dropped }
    },

    busy(key) {
      return Boolean(lines.get(key)?.busy)
    },
  }
}
