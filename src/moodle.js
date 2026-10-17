import { join } from 'node:path'
import { mkdir, stat } from 'node:fs/promises'
import { readJson, writeJson } from './store.js'
import { DIRS, BRAIN_URL } from './config.js'
import { digitsOf } from './jid.js'
import { log } from './log.js'

// Per-user Moodle MCP wiring.
//
// Each user who links an LMS account gets a dedicated `moodle-<digits>` server
// registered live on the opencode brain (POST /mcp — runtime only, nothing is
// written to opencode.json so registrations never trigger a watcher restart).
// The server spawns with XDG_CACHE_HOME pointed at creds/moodle-mcp/<digits>,
// so its token, cert chain and downloads are isolated to that user.
//
// Isolation is enforced at message time, not by the model: brain.ask() passes
// a `tools` map to opencode that disables every moodle-* server's tools except
// the caller's. A foreign user's tools are simply not in the session's tool
// set, so no prompt can talk the model into using another user's identity.

// Tool names exposed by the moodle-mcp package (server.py @mcp.tool() defs).
// Fallback only — the registry stores the actual list from a tools/list
// handshake at registration time, so a package upgrade can't leak a new tool
// to foreign users. opencode names tools `<server>_<tool>`.
const TOOLS = [
  'whoami', 'list_courses', 'agenda', 'course_contents', 'find_files',
  'read_document', 'download_file', 'search_lms', 'list_assignments',
  'assignment_status', 'get_grades', 'announcements', 'whats_new',
  'call_api', 'submit_assignment',
]

const FILE = join(DIRS.creds, 'moodle-users.json')
export const DATA_ROOT = join(DIRS.creds, 'moodle-mcp')

let registry = null
let registryMtime = 0
let liveCache = { at: 0, names: [] }

export function serverFor(digits) {
  const d = digitsOf(digits)
  return d ? `moodle-${d}` : null
}

export function dirFor(digits) {
  return join(DATA_ROOT, digitsOf(digits))
}

export async function load() {
  const data = await readJson(FILE, {})
  registry = data && typeof data === 'object' ? data : {}
  try { registryMtime = (await stat(FILE)).mtimeMs } catch { registryMtime = 0 }
  return registry
}

async function save() {
  await writeJson(FILE, registry)
}

// Registry is also written by scripts/moodle-setup.js — a separate process —
// so re-read it whenever the file changed on disk instead of trusting the
// in-memory copy from boot.
async function reg() {
  let mtime = 0
  try { mtime = (await stat(FILE)).mtimeMs } catch {}
  if (!registry || mtime !== registryMtime) await load()
  return registry
}

export async function list() {
  return { ...(await reg()) }
}

export async function entryFor(digits) {
  const d = digitsOf(digits)
  return d ? (await reg())[d] || null : null
}

export function serverConfigFor(digits) {
  return {
    type: 'local',
    command: ['uvx', 'moodle-mcp', 'serve'],
    enabled: true,
    environment: {
      MOODLE_URL: process.env.MOODLE_URL || 'https://lms.nust.edu.pk',
      XDG_CACHE_HOME: dirFor(digits),
    },
  }
}

// Names of moodle servers currently live on the brain. Cached briefly — this
// runs on every message, and a stale list for a few seconds just means a
// freshly-registered user's server isn't yet blocked for other sessions.
async function liveServers() {
  if (Date.now() - liveCache.at < 15_000) return liveCache.names
  try {
    const res = await fetch(`${BRAIN_URL}/mcp`, { signal: AbortSignal.timeout(5000) })
    if (res.ok) {
      const data = await res.json()
      liveCache = { at: Date.now(), names: Object.keys(data || {}) }
    }
  } catch {}
  return liveCache.names
}

export async function register(digits, meta = {}) {
  const d = digitsOf(digits)
  if (!d) throw new Error('no digits')
  const r = await reg()
  r[d] = { server: serverFor(d), ...meta, addedAt: Date.now() }
  await save()
  await addLive(d).catch((e) => log('moodle live-add failed for', d, '-', e.message))
  return r[d]
}

export async function unregister(digits) {
  const d = digitsOf(digits)
  const r = await reg()
  const entry = r[d]
  if (!entry) return false
  delete r[d]
  await save()
  await fetch(`${BRAIN_URL}/mcp/${entry.server}/disconnect`, { method: 'POST' }).catch(() => {})
  liveCache.at = 0
  return true
}

async function addLive(digits) {
  const server = serverFor(digits)
  await mkdir(dirFor(digits), { recursive: true })
  const res = await fetch(`${BRAIN_URL}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: server, config: serverConfigFor(digits) }),
  })
  if (!res.ok) throw new Error(`mcp add ${server} -> ${res.status}`)
  liveCache.at = 0
  return true
}

// Reconcile the running brain with the registry: bring up every registered
// user's server, drop any moodle server that isn't registered (e.g. a stale
// shared `moodle` left over from before this existed). Called at boot —
// opencode may still be starting, so retry a few times.
export async function syncLive() {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`${BRAIN_URL}/mcp`)
      if (!res.ok) throw new Error(`status ${res.status}`)
      const live = Object.keys(await res.json() || {})
      const r = await reg()
      const wanted = new Set(Object.values(r).map((e) => e.server))
      for (const d of Object.keys(r)) {
        if (!live.includes(serverFor(d))) {
          await addLive(d)
          log('moodle server synced:', serverFor(d))
        }
      }
      for (const name of live) {
        if ((name === 'moodle' || name.startsWith('moodle-')) && !wanted.has(name)) {
          await fetch(`${BRAIN_URL}/mcp/${name}/disconnect`, { method: 'POST' }).catch(() => {})
          log('moodle server disconnected:', name)
        }
      }
      liveCache.at = 0
      return true
    } catch (e) {
      if (attempt === 4) { log('moodle sync failed:', e.message); return false }
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
    }
  }
  return false
}

// The `tools` map for a message POST: disables every moodle server's tools
// except the caller's own. ownerDigits may be '' (unresolved sender) — then
// every moodle tool is off. Returns null when there's nothing moodle to gate.
export async function toolMapFor(ownerDigits, liveNames = null) {
  const caller = digitsOf(ownerDigits)
  const r = await reg()
  const live = liveNames || await liveServers()
  const all = new Set([...Object.values(r).map((e) => e.server), ...live])
  const own = caller ? serverFor(caller) : null
  // Prefer each registry entry's recorded tool list (captured from the real
  // tools/list handshake); fall back to the packaged defaults.
  const byServer = new Map(Object.values(r).map((e) => [e.server, e]))
  const tools = {}
  for (const name of all) {
    if (name !== 'moodle' && !name.startsWith('moodle-')) continue
    if (name === own) continue
    const names = byServer.get(name)?.tools || TOOLS
    for (const t of names) tools[`${name}_${t}`] = false
  }
  return Object.keys(tools).length ? tools : null
}
