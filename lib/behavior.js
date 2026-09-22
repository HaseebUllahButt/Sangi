import { FILES } from './config.js'
import { readJson, writeJson } from './store.js'
import { textPart } from '../brain.js'

// Standing preferences the user has stated in conversation, persisted so they
// survive a restart.

const MAX_NOTES = 12
let state = { notes: [] }

export async function load() {
  const saved = await readJson(FILES.behavior, null)
  state = {
    notes: Array.isArray(saved?.notes) ? saved.notes.filter(Boolean).slice(-MAX_NOTES) : [],
  }
}

async function save() {
  await writeJson(FILES.behavior, state)
}

export function contextPart() {
  if (!state.notes.length) return null
  const lines = [
    '[Persistent behavior preferences from the user — follow these on every reply.]',
  ]
  for (const note of state.notes) lines.push(`- ${note}`)
  return textPart(lines.join('\n'))
}

function clean(body) {
  return String(body || '').replace(/@\d{5,20}\b/g, '').replace(/\s+/g, ' ').trim()
}

// Returns a confirmation string when the message was a preference change, or
// null when it was ordinary conversation that should go to the agent.
export async function maybeApply(body) {
  const text = clean(body)
  const lower = text.toLowerCase()
  const explicit =
    /(?:adjust|change|modify|update|from now on|always|never|remember|make it so)/.test(lower) &&
    /(?:behavio|prefer|reply|respond|send|message)/.test(lower)

  if (!explicit) return null

  const note = text.slice(0, 300)
  if (note && !state.notes.includes(note)) state.notes.push(note)
  state.notes = state.notes.slice(-MAX_NOTES)
  await save()
  return "Got it. I'll keep that as a standing preference."
}

export async function forget() {
  state = { notes: [] }
  await save()
}
