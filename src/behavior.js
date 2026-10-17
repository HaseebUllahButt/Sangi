import { FILES, ADMIN_NUMBERS } from './config.js'
import { readJson, writeJson } from './store.js'
import { textPart } from './brain.js'

const MAX_NOTES = 12
let state = { scopes: {} }
let loaded = false
let loading
const cleanNotes = notes => Array.isArray(notes) ? notes.filter(note => typeof note === 'string').slice(-MAX_NOTES) : []

export async function load() {
  loading = (async () => {
    const saved = await readJson(FILES.behavior, {})
    state = { scopes: Object.fromEntries(Object.entries(saved?.scopes || {}).map(([scope, notes]) => [scope, cleanNotes(notes)])) }
    // Older global notes came only from the admin. Keep them in that admin's
    // private conversation, never in a group or another person's context.
    if (Array.isArray(saved?.notes) && saved.notes.length) {
      const owner = ADMIN_NUMBERS[0] ? `${ADMIN_NUMBERS[0]}@s.whatsapp.net` : 'default'
      state.scopes[owner] = cleanNotes(saved.notes)
    }
    loaded = true
  })()
  await loading
}

async function ensure() {
  if (loading) await loading
  else if (!loaded) await load()
}
const save = () => writeJson(FILES.behavior, state)

export function contextPart(scope = 'default') {
  const notes = state.scopes[scope] || []
  return notes.length ? textPart('[Standing preferences for this conversation only. Newer entries override conflicting older ones.]\n' + notes.map(note => `- ${note}`).join('\n')) : null
}

const DIRECTIVE_RE = /\b(?:from now on|going forward|always|never|stop|don'?t|do not|no more|keep it|make sure you)\b/i
const STYLE_RE = /\b(?:repl(?:y|ies)|respond|response|answer|tone|voice|wording|phrasing|say|speak|talk|call me|brief|short|concise|verbose|long|emoji|dash(?:es)?|exclamation|greeting|language|urdu|english)\b/i
const ADDRESSED_RE = /\b(?:you|your|you're|ur)\b/i
const SHORT_STYLE_RE = /^(?:be (?:brief|concise)|keep (?:it|your (?:replies|answers)) (?:short|brief|concise)|(?:please )?(?:reply|respond|speak|talk|answer) in (?:english|urdu|roman urdu)|(?:please )?(?:don't|do not|never|stop) (?:use|using|add|adding) (?:any )?(?:emoji|emojis|em dashes|exclamation marks))[.!]?$/i
const SENSITIVE_RE = /\b(?:password|passcode|otp|api[ _-]?key|secret|token|authorization|bearer)\b/i

export async function maybeApply(body, scope = 'default') {
  const text = String(body || '').replace(/@\d{5,20}\b/g, '').replace(/\s+/g, ' ').trim()
  if (!text || text.length > 260 || SENSITIVE_RE.test(text)) return null
  // A mixed message still reaches the agent, but the task part must not become
  // a permanent instruction replayed on every later request.
  const note = text.split(/\s+(?:and|also|but)\s+(?=(?:please |can you )?(?:send|fetch|get|find|check|book|build|create|email|download)\b)/i)[0].trim()
  if (!SHORT_STYLE_RE.test(note) && !(DIRECTIVE_RE.test(note) && STYLE_RE.test(note) && ADDRESSED_RE.test(note))) return null
  if (note.length > 200) return null
  await ensure()
  const notes = state.scopes[scope] ||= []
  state.scopes[scope] = [...notes.filter(existing => existing !== note), note].slice(-MAX_NOTES)
  await save()
  return note
}

export async function forget(scope = 'default') {
  await ensure()
  delete state.scopes[scope]
  await save()
}
