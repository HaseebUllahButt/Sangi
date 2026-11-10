import { TIMEZONE } from './config.js'

// Small time helpers that work in the owner's time zone.

export function offsetMinutes(at = Date.now(), tz = TIMEZONE) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
    .formatToParts(new Date(at)).find((p) => p.type === 'timeZoneName')?.value || 'GMT'
  const m = name.match(/GMT([+-])(\d{2}):?(\d{2})?/)
  if (!m) return 0
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0))
}

export function nowText(at = Date.now(), tz = TIMEZONE) {
  const text = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(at))
  const off = offsetMinutes(at, tz)
  const sign = off < 0 ? '-' : '+'
  const abs = Math.abs(off)
  return `${text} (${tz}, UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')})`
}

export function localText(at, tz = TIMEZONE) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(at))
}

// "+600" (seconds from now), an ISO time with an offset, or a local ISO time
// such as "2026-11-07T17:00" read in the owner's time zone.
export function parseWhen(value, now = Date.now(), tz = TIMEZONE) {
  const raw = String(value ?? '').trim()
  if (!raw) throw new Error('say when')
  const rel = raw.match(/^\+(\d+)$/)
  if (rel) return now + Number(rel[1]) * 1000
  const local = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (local) {
    const [, y, mo, d, h, mi, s] = local.map(Number)
    const guess = Date.UTC(y, mo - 1, d, h, mi, s || 0)
    // Two passes cover a time zone that changes offset near the moment.
    let at = guess - offsetMinutes(guess, tz) * 60_000
    at = guess - offsetMinutes(at, tz) * 60_000
    return at
  }
  const at = Date.parse(raw)
  if (Number.isNaN(at)) throw new Error(`cannot read the time "${raw}". Use +seconds or 2026-01-31T17:00`)
  return at
}

function weekday(at, tz) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(new Date(at))
}

// The next run after `at` for a repeat rule. Keeps the same local clock time.
export function nextRun(at, repeat, tz = TIMEZONE) {
  const keepClock = (t) => t + (offsetMinutes(at, tz) - offsetMinutes(t, tz)) * 60_000
  const DAY = 86_400_000
  switch (repeat) {
    case 'hourly': return at + 3_600_000
    case 'daily': return keepClock(at + DAY)
    case 'weekly': return keepClock(at + 7 * DAY)
    case 'weekdays': {
      let t = keepClock(at + DAY)
      while (['Sat', 'Sun'].includes(weekday(t, tz))) t = keepClock(t + DAY)
      return t
    }
    case 'monthly': {
      const d = new Date(at + offsetMinutes(at, tz) * 60_000)
      const day = d.getUTCDate()
      d.setUTCDate(1)
      d.setUTCMonth(d.getUTCMonth() + 1)
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()
      d.setUTCDate(Math.min(day, last))
      const guess = d.getTime()
      return guess - offsetMinutes(guess - offsetMinutes(at, tz) * 60_000, tz) * 60_000
    }
    default: {
      const every = String(repeat || '').match(/^every (\d+) ?(m|min|minutes|h|hours)$/)
      if (every) {
        const n = Number(every[1]) * (every[2].startsWith('h') ? 60 : 1)
        return at + Math.max(15, n) * 60_000
      }
      return null
    }
  }
}

export const REPEATS = ['hourly', 'daily', 'weekdays', 'weekly', 'monthly', 'every N minutes', 'every N hours']

export function validRepeat(repeat) {
  if (!repeat || repeat === 'none' || repeat === 'once') return null
  const value = String(repeat).toLowerCase().trim()
  if (nextRun(Date.now(), value) == null) throw new Error(`repeat must be one of: ${REPEATS.join(', ')}`)
  return value
}
