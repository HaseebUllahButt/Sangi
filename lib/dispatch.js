import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson, writeJson } from './store.js'
import { ask, textPart } from '../brain.js'
import * as knowledge from './knowledge.js'
import { log } from './log.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const FILE = join(ROOT, 'creds', 'dispatch-map.json')

// Map: parentJid -> { type -> subSessionId }
let map = {}
let loaded = false

export async function load() {
  const data = await readJson(FILE, {})
  map = data && typeof data === 'object' ? data : {}
  loaded = true
  await knowledge.load().catch(() => {})
  return map
}

async function save() {
  await writeJson(FILE, map)
}

// Sub-agent: Luna xhigh via the ChatGPT/Codex subscription — the openai
// provider carries OAuth seeded from ~/.codex/auth.json. If that credential
// ever dies (shared refresh-token rotation with the codex CLI), the ladder
// degrades to the free muse models instead of dropping the job.
const SUB_AGENT_MODELS = (process.env.SUB_AGENT_MODELS || 'openai/gpt-5.6-luna,muse-spark-1.3-contributor-free,opencode/big-pickle').split(',').map(s=>s.trim()).filter(Boolean)

// One in-flight run per sub-session. A second "enroll me" while the first is
// still working queues behind it here instead of double-posting to the same
// opencode session — and index.js polls this count to avoid restarting mid-job.
const running = new Map()

export function activeCount() {
  return running.size
}

function subSessionId(parentJid, type) {
  const safeType = String(type).replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'generic'
  return `${parentJid}::${safeType}`
}

export function getSubSession(parentJid, type) {
  return map[parentJid]?.[type] || null
}

export async function ensureSubSession(parentJid, type) {
  if (!loaded) await load()
  if (!map[parentJid]) map[parentJid] = {}
  if (map[parentJid][type]) return map[parentJid][type]
  const sid = subSessionId(parentJid, type)
  map[parentJid][type] = sid
  await save()
  return sid
}

// Detect dispatchable tasks from user text
export function detectTasks(text) {
  const t = String(text || '').toLowerCase()
  const tasks = []
  // Calendar / scheduling
  if (/(calendar|meeting|schedule|invite|event|calendar\.google|outlook|kalendra|book.*slot|find.*hour|availability)/i.test(t)) {
    tasks.push({ type: 'calendar', prompt: text, priority: 1 })
  }
  // PORTAL
  if (/(portal|portal\.school|lab.*submission|upload.*lab|download.*lab|enrol|enrollment key|course.*\d)/i.test(t)) {
    tasks.push({ type: 'portal', prompt: text, priority: 1 })
  }
  // Generic dispatchable if mentions sub-agent or multi-step
  if (tasks.length === 0 && /(set up|setup|dispatch|sub.agent)/i.test(t) && t.length > 20) {
    // let main brain decide — mark as generic dispatch
    tasks.push({ type: 'generic', prompt: text, priority: 0 })
  }
  return tasks
}

async function runTask(parentJid, task, owner, parts, role) {
  const { type, prompt } = task
  const subSid = await ensureSubSession(parentJid, type)
  // Include only knowledge visible to this direct chat or group context.
  const know = (await knowledge.visibleTo({ number: owner, jid: parentJid })).filter(e => e.type === type)
  const knowText = know.length ? `\n[Central knowledge for ${type}:\n${know.slice(-3).map(e=>`- ${e.key}: ${JSON.stringify(e.value).slice(0,300)}`).join('\n')}\n]` : ''
  // Forward the original message parts (images, files, voice transcripts) so
  // the sub-agent sees what the sender saw — e.g. an enrolment code in a photo.
  const askParts = [
    textPart(`[Sub-agent dispatch: type=${type} parent=${parentJid} requester=${owner || 'unknown'} role=${role || 'unknown'}${knowText}]`),
    ...(Array.isArray(parts) && parts.length ? parts : [textPart(prompt)]),
  ]
  log('dispatch', type, '->', subSid)
  // Sub-agents run the SUB_AGENT_MODELS ladder (Luna first); on total failure
  // fall back to the default ladder rather than dropping the job.
  let out = null
  try {
    out = await ask(subSid, askParts, false, SUB_AGENT_MODELS, owner)
  } catch (e) {
    log('dispatch', type, 'sub-agent models failed:', e.message)
  }
  if (!out) out = await ask(subSid, askParts, false, null, owner)
  // Save result to this owner's knowledge if sub-agent produced workflow/dom
  if (out && out.text) {
    // Heuristic: if output contains PORTAL workflow or calendar ID, save it
    if (type === 'portal' && /lab|upload|download|submission|DOM/i.test(out.text)) {
      await knowledge.put({ type: 'portal', key: `workflow:${parentJid}`, value: out.text.slice(0, 2000), meta: { subSid }, owner })
    }
    if (type === 'calendar' && /eventId|meeting|calendar/i.test(out.text)) {
      await knowledge.put({ type: 'calendar', key: `last:${parentJid}`, value: out.text.slice(0, 2000), meta: { subSid }, owner })
    }
  }
  return out
}

export function dispatchTask(parentJid, task, owner = '', parts = null, role = '') {
  const key = `${parentJid}:${task.type}`
  const prev = running.get(key) || Promise.resolve()
  const run = prev.catch(() => {}).then(() => runTask(parentJid, task, owner, parts, role))
  running.set(key, run)
  run.finally(() => { if (running.get(key) === run) running.delete(key) }).catch(() => {})
  return run
}

export async function dispatchAll(parentJid, text, owner = '', parts = null, role = '') {
  const tasks = detectTasks(text)
  if (!tasks.length) return null
  // Parallel dispatch
  const results = await Promise.all(tasks.map(t => dispatchTask(parentJid, t, owner, parts, role).then(out => ({ type: t.type, out })).catch(err => ({ type: t.type, error: err.message }))))
  return results
}

export async function clear(parentJid, type) {
  if (!loaded) await load()
  if (type) {
    if (map[parentJid]) delete map[parentJid][type]
  } else {
    delete map[parentJid]
  }
  await save()
}
