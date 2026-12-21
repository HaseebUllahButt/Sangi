import { TIMING } from './config.js'

// One line per conversation. Messages that arrive close together from the
// same person become one request ("get assignments" + "only overdue").
// While a request runs, new messages wait and go together in the next one.
// "status" and "stop" never wait in line.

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
    while (n < l.waiting.length && n < 8 && l.waiting[n].sender === first.sender && !l.waiting[n].alone && !first.alone) n++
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
      if (l.waiting.length) schedule(key, 0)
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
      if (l.busy) return
      const waited = Date.now() - l.firstAt
      schedule(key, item.alone ? 0 : Math.max(0, Math.min(TIMING.burstQuietMs, TIMING.burstMaxWaitMs - waited)))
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
