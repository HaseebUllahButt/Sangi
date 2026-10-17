import { FILES } from './config.js'
import { readJson, writeJson } from './store.js'
import { normalize } from './jid.js'
import { log } from './log.js'

// Which groups the bot is switched on in. A group is off until an owner runs
// !activate inside it; after that everyone in the group may talk to the bot.

let active = new Set()

export async function load() {
  const saved = await readJson(FILES.groups, null)
  if (Array.isArray(saved)) {
    active = new Set(saved.map(normalize).filter(Boolean))
  } else {
    // Carry over the pre-refactor file name so existing approvals survive.
    const legacy = await readJson(FILES.legacyGroups, [])
    active = new Set((Array.isArray(legacy) ? legacy : []).map(normalize).filter(Boolean))
    if (active.size) {
      await save()
      log('migrated', active.size, 'group(s) from allowed-groups.json')
    }
  }
  log('active groups:', active.size)
}

async function save() {
  await writeJson(FILES.groups, [...active])
}

export function isActive(jid) {
  return active.has(normalize(jid))
}

export async function activate(jid) {
  const key = normalize(jid)
  if (!key) return false
  if (active.has(key)) return false
  active.add(key)
  await save()
  return true
}

export async function deactivate(jid) {
  const key = normalize(jid)
  if (!active.delete(key)) return false
  await save()
  return true
}

export function list() {
  return [...active]
}
