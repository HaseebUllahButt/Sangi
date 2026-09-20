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

// Model for sub-agents — Luna at xhigh if available, fallback to spark
const LUNA_MODEL = process.env.LUNA_MODEL || 'luna-xhigh'
const SUB_AGENT_MODELS = (process.env.SUB_AGENT_MODELS || `${LUNA_MODEL},muse-spark-1.2-contributor-free,muse-spark-1.3-contributor-free`).split(',').map(s=>s.trim()).filter(Boolean)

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

export async function dispatchTask(parentJid, task) {
  const { type, prompt } = task
  const subSid = await ensureSubSession(parentJid, type)
  // Include knowledge context for sub-agent
  const know = await knowledge.getByType(type)
  const knowText = know.length ? `\n[Central knowledge for ${type}:\n${know.slice(-3).map(e=>`- ${e.key}: ${JSON.stringify(e.value).slice(0,300)}`).join('\n')}\n]` : ''
  const parts = [
    textPart(`[Sub-agent dispatch: type=${type} parent=${parentJid}${knowText}]`),
    textPart(prompt),
  ]
  log('dispatch', type, '->', subSid)
  // Ask sub-agent with Luna xhigh if available — try models in order
  let out = null
  for (const model of SUB_AGENT_MODELS) {
    try {
      // Temporarily override brain model via env for this call
      const prev = process.env.BRAIN_MODEL
      process.env.BRAIN_MODEL = model
      out = await ask(subSid, parts)
      process.env.BRAIN_MODEL = prev
      if (out) break
    } catch (e) {
      log('dispatch', type, 'model', model, 'failed:', e.message)
    }
  }
  if (!out) out = await ask(subSid, parts)
  // Save result to central knowledge if sub-agent produced workflow/dom
  if (out && out.text) {
    // Heuristic: if output contains PORTAL workflow or calendar ID, save it
    if (type === 'portal' && /lab|upload|download|submission|DOM/i.test(out.text)) {
      await knowledge.put({ type: 'portal', key: `workflow:${parentJid}`, value: out.text.slice(0, 2000), meta: { subSid } })
    }
    if (type === 'calendar' && /eventId|meeting|calendar/i.test(out.text)) {
      await knowledge.put({ type: 'calendar', key: `last:${parentJid}`, value: out.text.slice(0, 2000), meta: { subSid } })
    }
  }
  return out
}

export async function dispatchAll(parentJid, text) {
  const tasks = detectTasks(text)
  if (!tasks.length) return null
  // Parallel dispatch
  const results = await Promise.all(tasks.map(t => dispatchTask(parentJid, t).then(out => ({ type: t.type, out })).catch(err => ({ type: t.type, error: err.message }))))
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
