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

// A standing preference is a short instruction aimed at the bot about how it
// communicates. The old test matched any sentence pairing a word like "change"
// with a word like "message", which swallowed ordinary requests: "in that
// message i meant code change, what did u make of it" became a permanent note
// injected into every later prompt. Three signals now have to line up.
const DIRECTIVE_RE = /\b(?:from now on|going forward|always|never|stop|don'?t|do not|no more|keep it|make sure you)\b/
const STYLE_RE = /\b(?:repl(?:y|ies)|respond|response|answer|tone|voice|wording|phrasing|say|speak|talk|call me|brief|short|concise|verbose|long|emoji|dash(?:es)?|exclamation|greeting|language|urdu|english)\b/
const ADDRESSED_RE = /\b(?:you|your|you're|ur)\b/
const MAX_NOTE = 200

// Returns the captured note when the message states a standing preference, or
// null otherwise. Capturing never replaces the reply: the message still goes to
// the agent, so a request that also carries a preference still gets done.
export async function maybeApply(body) {
  const text = clean(body)
  if (!text || text.length > 260) return null
  const lower = text.toLowerCase()
  if (!DIRECTIVE_RE.test(lower) || !STYLE_RE.test(lower) || !ADDRESSED_RE.test(lower)) return null

  const note = text.slice(0, MAX_NOTE)
  if (!state.notes.includes(note)) state.notes.push(note)
  state.notes = state.notes.slice(-MAX_NOTES)
  await save()
  return note
}

export async function forget() {
  state = { notes: [] }
  await save()
}
