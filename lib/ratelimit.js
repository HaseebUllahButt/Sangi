// Sliding-window limiter. Each rule is {windowMs, limit}; a key has to satisfy
// every rule. Two rules (per-minute + per-hour) stop both a burst and a slow
// steady drip, which is what "can talk but can't abuse it" actually needs.

export class RateLimiter {
  constructor(rules) {
    this.rules = rules.filter((rule) => rule.limit > 0)
    this.longestWindow = Math.max(0, ...this.rules.map((rule) => rule.windowMs))
    this.hits = new Map()
  }

  // Returns {ok} — and records the hit only when allowed, so a blocked sender
  // does not push their own window further out by retrying.
  check(key) {
    if (this.rules.length === 0) return { ok: true }
    const now = Date.now()
    let stamps = this.hits.get(key)
    if (!stamps) {
      stamps = []
      this.hits.set(key, stamps)
    }
    while (stamps.length && now - stamps[0] > this.longestWindow) stamps.shift()

    for (const rule of this.rules) {
      let count = 0
      for (let i = stamps.length - 1; i >= 0; i--) {
        if (now - stamps[i] > rule.windowMs) break
        count++
      }
      if (count >= rule.limit) {
        return { ok: false, rule, retryInMs: rule.windowMs - (now - stamps[stamps.length - count]) }
      }
    }

    stamps.push(now)
    if (this.hits.size > 5000) this.prune(now)
    return { ok: true }
  }

  prune(now = Date.now()) {
    for (const [key, stamps] of this.hits) {
      if (!stamps.length || now - stamps[stamps.length - 1] > this.longestWindow) {
        this.hits.delete(key)
      }
    }
  }
}
