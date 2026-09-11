import { writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DIRS } from './config.js'

const UNITS = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400,
}

const IN_RE = /^remind(?: me)?\s+(?:in\s+)?(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)?\b\s*(?:to\s+)?(.*)$/is
const AT_RE = /^remind(?: me)?\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:to\s+)?(.*)$/is

export function parse(text) {
  const value = String(text || '').trim()

  const relative = IN_RE.exec(value)
  if (relative) {
    const amount = Number(relative[1])
    const multiplier = UNITS[(relative[2] || 'm').toLowerCase()]
    if (!multiplier || amount <= 0) return null
    return { due: Date.now() + amount * multiplier * 1000, text: relative[3].trim() }
  }

  const absolute = AT_RE.exec(value)
  if (absolute) {
    let hour = Number(absolute[1])
    const minute = Number(absolute[2] || 0)
    const meridiem = (absolute[3] || '').toLowerCase()
    if (hour > 23 || minute > 59) return null
    if (meridiem === 'pm' && hour < 12) hour += 12
    if (meridiem === 'am' && hour === 12) hour = 0
    const when = new Date()
    when.setHours(hour, minute, 0, 0)
    if (when.getTime() <= Date.now()) when.setDate(when.getDate() + 1)
    return { due: when.getTime(), text: absolute[4].trim() }
  }

  return null
}

export async function schedule(jid, due, text) {
  await mkdir(DIRS.taskQueue, { recursive: true })
  const file = join(DIRS.taskQueue, `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`)
  await writeFile(file, JSON.stringify({
    id: `remind-${Date.now()}`,
    at: new Date(due).toISOString(),
    action: 'send',
    text: text || 'Your reminder.',
    targetJid: jid,
  }))
  return new Date(due)
}
