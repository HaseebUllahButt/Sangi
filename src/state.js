import { FILES } from './config.js'
import { readSafe, writeJson } from './store.js'

// All bot state lives in one small JSON file. It is read once at start and
// written after each change (writes are serialized by writeJson).

const EMPTY = () => ({
  version: 2,
  brain: null,     // { sessionId, account, startedAt }
  recent: [],      // last messages with the owner, see recent.js
  tasks: [],       // recent WhatsApp jobs and their Helm chats
  routines: [],    // see routines.js
  approvals: [],   // see outgoing.js
  sendReservations: [], // persisted rolling quota; reserve before network I/O
  received: {},    // bounded WhatsApp message ids for restart deduplication
  ownerInbox: {},  // owner messages that no agent has yet, see journal.js
  unsent: [],      // answers that wait for WhatsApp, see replies.js
  pendingCheck: null, // { messageId, taskId, title, after, at } for picture check replies
  settings: { approveSends: true, approvalAuthority: 'owner' },
  whatsappVersion: null,
  nextId: 1,
})

export let state = EMPTY()

export async function load() {
  const saved = await readSafe(FILES.state, null)
  state = { ...EMPTY(), ...(saved?.version === 2 ? saved : {}) }
  state.settings = { ...EMPTY().settings, ...(state.settings || {}) }
  // Old versions let the agent toggle direct sends. On the first upgrade,
  // return to approval-on until the owner explicitly chooses otherwise.
  if (saved && saved.settings?.approvalAuthority !== 'owner') {
    state.settings.approveSends = true
    state.settings.approvalAuthority = 'owner'
    state.approvals = [] // older previews were not always bound to the full payload
    await save()
  }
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
