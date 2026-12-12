import { FILES } from './config.js'
import { readJson, writeJson } from './store.js'

// All bot state lives in one small JSON file. It is read once at start and
// written after each change (writes are serialized by writeJson).

const EMPTY = () => ({
  version: 2,
  brain: null,     // { sessionId, account, startedAt }
  tasks: [],       // recent WhatsApp jobs and their Helm chats
  routines: [],    // see routines.js
  approvals: [],   // see outgoing.js
  settings: { approveSends: true },
  whatsappVersion: null,
  nextId: 1,
})

export let state = EMPTY()

export async function load() {
  const saved = await readJson(FILES.state, null)
  state = { ...EMPTY(), ...(saved?.version === 2 ? saved : {}) }
  state.settings = { ...EMPTY().settings, ...(state.settings || {}) }
  return state
}

export function save() {
  return writeJson(FILES.state, state)
}

export function newId() {
  return String(state.nextId++)
}

export function reset() {
  state = EMPTY()
}
