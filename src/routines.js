import { TIMING } from './config.js'
import { state, save, newId } from './state.js'
import { nextRun, localText } from './time.js'
import { scoped } from './log.js'

// Reminders and repeating jobs. Each one has an owner, the chat it reports
// to, where it delivers, what it does, when it runs next and how it went last.
//   kind "reminder": send the text as is
//   kind "task":     run the text as an instruction and send the answer

const log = scoped('routines')
export const MAX_PER_PERSON = 25
let timer = null

export function create({ owner, chat, to, kind, text, title, at, repeat }) {
  const mine = state.routines.filter((r) => r.owner === owner && r.active)
  if (mine.length >= MAX_PER_PERSON) throw new Error(`there are already ${MAX_PER_PERSON} active routines; cancel some first`)
  if (at < Date.now() - 60_000) throw new Error('that time has already passed')
  if (at > Date.now() + 366 * 86_400_000) throw new Error('that is more than a year away')
  const routine = {
    id: newId(), owner, chat, to: to || chat, kind, text, title: title || text.slice(0, 60),
    repeat: repeat || null, next: at, active: true, createdAt: Date.now(),
    lastRun: null, lastResult: null, runs: 0,
  }
  state.routines.push(routine)
  return routine
}

export function describe(r) {
  const when = r.active ? `next ${localText(r.retryAt || r.next)}` : r.done ? 'done' : `paused${r.pausedReason ? ` (${r.pausedReason})` : ''}`
  const repeat = r.repeat ? `, repeats ${r.repeat}` : ''
  const target = r.to !== r.chat ? `, to ${r.toLabel || r.to}` : ''
  const last = r.lastResult ? `, last: ${r.lastResult}` : ''
  return `#${r.id} [${r.kind}] ${r.title} - ${when}${repeat}${target}${last}`
}

export function forOwner(owner) {
  return state.routines.filter((r) => r.owner === owner && !r.done)
}

export function find(id) {
  return state.routines.find((r) => r.id === String(id).replace('#', ''))
}

export function remove(id) {
  state.routines = state.routines.filter((r) => r.id !== id)
}

// Moves a routine to its next run after it ran (or was skipped).
function advance(r, ranAt) {
  if (!r.repeat) {
    r.active = false
    r.done = true
    return
  }
  let next = nextRun(r.next, r.repeat)
  // After downtime, skip runs that were missed instead of firing them all.
  while (next != null && next <= ranAt) next = nextRun(next, r.repeat)
  if (next == null) { r.active = false; r.done = true } else r.next = next
}

export async function runOne(r, execute) {
  const startedAt = Date.now()
  r.lastRun = startedAt
  r.runs = (r.runs || 0) + 1
  try {
    const result = await execute(r)
    r.lastResult = result || 'ok'
  } catch (err) {
    r.lastResult = `failed: ${String(err.message).slice(0, 120)}`
    log('routine', r.id, 'failed:', err.message)
  }
  return r.lastResult
}

// Items run side by side. A task can take an hour, and a reminder must not wait
// for it. An item that still runs is not started again.
const busy = new Set()

async function runDue(r, execute) {
  busy.add(r.id)
  try {
    const now = Date.now()
    // Missed by more than six hours while the bot was off: skip a repeating
    // one to its next time, but still deliver a missed one-time reminder.
    if (!(r.repeat && now - r.next > 6 * 3_600_000)) {
      if (r.kind === 'task') {
        // Still set from before: a restart cut this task off.
        r.interrupted = Boolean(r.startedAt)
        r.startedAt = now
        await save()
      }
      const result = await runOne(r, execute)
      // Retry only personal reminders. Replaying tasks can repeat side effects.
      if (r.kind === 'reminder' && r.to === r.chat && String(result).startsWith('failed:')) {
        r.retryAt = Date.now() + 60_000
        return
      }
    }
    delete r.retryAt
    delete r.startedAt
    delete r.interrupted
    advance(r, Date.now())
  } finally {
    busy.delete(r.id)
    await save()
  }
}

async function tick(execute) {
  const now = Date.now()
  // Clean out finished one-time items after a week.
  const before = state.routines.length
  state.routines = state.routines.filter((r) => !(r.done && now - (r.lastRun || r.createdAt) > 7 * 86_400_000))
  if (state.routines.length !== before) await save()
  await Promise.all(state.routines
    .filter((r) => r.active && r.next <= now && !(r.retryAt > now) && !busy.has(r.id))
    .map((r) => runDue(r, execute)))
}

export function start(execute) {
  if (timer) return
  timer = setInterval(() => tick(execute).catch((err) => log('tick failed:', err.message)), TIMING.routineTickMs)
  timer.unref?.()
}

export function stop() {
  clearInterval(timer)
  timer = null
}

export const _test = { tick, advance }
