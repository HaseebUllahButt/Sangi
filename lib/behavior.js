import { FILES } from './config.js'
import { readJson, writeJson } from './store.js'
import { textPart } from '../brain.js'

// Standing preferences the user has stated in conversation ("stop captioning
// images"), persisted so they survive a restart.

const MAX_NOTES = 12
let state = { imageCaption: false, notes: [] }

export function current() {
  return state
}

export async function load() {
  const saved = await readJson(FILES.behavior, null)
  state = {
    imageCaption: saved?.imageCaption === true,
    notes: Array.isArray(saved?.notes) ? saved.notes.filter(Boolean).slice(-MAX_NOTES) : [],
  }
}

async function save() {
  await writeJson(FILES.behavior, state)
}

export function contextPart() {
  const lines = [
    '[Persistent behavior preferences from the user — follow these on every reply.]',
    state.imageCaption
      ? '- Include a short filename caption when sending generated images.'
      : '- Send generated images without a caption message or filename caption.',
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
  const mentionsMedia = /(?:image|picture|generated|send|message)/.test(lower)
  const asksNoCaption = /(?:no|without|dont|don't|do not|remove|stop).*caption/.test(lower) && mentionsMedia
  const asksCaption = /(?:include|add|show|with|send).*caption/.test(lower) && mentionsMedia
  const explicit =
    /(?:adjust|change|modify|update|from now on|always|never|remember|make it so)/.test(lower) &&
    /(?:behavio|prefer|reply|respond|send|image|caption|message)/.test(lower)

  if (!asksNoCaption && !asksCaption && !explicit) return null

  if (asksNoCaption) {
    state.imageCaption = false
    state.notes = state.notes.filter((note) => !/caption/i.test(note))
    await save()
    return 'Got it. Generated images will be sent without a caption from now on.'
  }
  if (asksCaption) {
    state.imageCaption = true
    await save()
    return 'Got it. Generated images can include a caption from now on.'
  }

  const note = text.slice(0, 300)
  if (note && !state.notes.includes(note)) state.notes.push(note)
  state.notes = state.notes.slice(-MAX_NOTES)
  await save()
  return "Got it. I'll keep that as a standing preference."
}

export async function forget() {
  state = { imageCaption: false, notes: [] }
  await save()
}
