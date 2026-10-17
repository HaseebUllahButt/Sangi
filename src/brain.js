import { readFile, writeFile, mkdir, stat, readdir } from 'node:fs/promises'
import { join, dirname, basename, isAbsolute, extname, resolve, relative } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { ROOT, DIRS, BRAIN_URL } from './config.js'
import * as portal from './portal.js'
import { writeJson } from './store.js'
import { requestBackend } from './isolation/transport.js'
import { ensureTenant, importParts, hostPath, exportFile } from './isolation/tenants.js'
import { attachmentManifest } from './reply.js'
import { BRAIN_MODELS, modelsForParts, modelPayload, classifyFailure, legacyRouterPermissions } from './model-policy.js'

const BASE = BRAIN_URL
const SESSION_FILE = join(DIRS.creds, 'wa-sessions.json')
const DATA_DIR = DIRS.downloads
// Overridable so tests can point at a scratch directory instead of the live
// workspace, which the running bot scans on every turn.
const WORKSPACE = DIRS.workspace
const SEARCH_DIRS = [WORKSPACE, DATA_DIR, ROOT]
const configuredTimeout = Number(process.env.BRAIN_TIMEOUT_MS)
const OPENCODE_TIMEOUT_MS = configuredTimeout > 0 && Number.isFinite(configuredTimeout)
  ? configuredTimeout : 5 * 60 * 1000
const MAX_WORKSPACE_OUTPUTS = 8

const backendContext = new AsyncLocalStorage()
const currentBackend = () => backendContext.getStore() || null
const sessionFile = () => currentBackend()?.sessionFile || SESSION_FILE
const stashDirectory = () => join(dirname(sessionFile()), 'stashed-sessions')
const endpoint = url => currentBackend()?.baseURL ? String(url).replace(BASE, currentBackend().baseURL) : url
const brainFetch = (url, options = {}) => requestBackend(currentBackend(), endpoint(url), options)
export const withBrainBackend = (backend, run) => backendContext.run(backend, run)

// Directories that never hold a deliverable and can be enormous. Walking into
// node_modules/.git would turn every reply into a slow scan and attach source
// files nobody asked for.
const WALK_SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '__pycache__', '.venv', 'venv', 'env',
  'dist', 'build', 'out', '.next', '.nuxt', '.cache', '.npm', '.local', '.config',
  'site-packages', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'coverage', '.tox',
])
const WALK_MAX_DEPTH = 6
const WALK_MAX_SCAN = 5000

// Extensions safe to auto-attach from workspace/. Documents, media, archives and
// notebooks the agent produced. Code/HTML is deliberately absent so a build tree
// does not arrive as fifty attachments; those are attached only when the reply
// names them (see findMentionedFiles).
const WORKSPACE_DELIVERABLE = /\.(?:png|jpe?g|webp|bmp|gif|tiff?|svg|pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|csv|tsv|txt|md|markdown|json|ipynb|zip|7z|rar|gz|tgz|tar|mp3|wav|m4a|mp4|webm|mov|ogg)$/i
// Broader set, used only when the reply explicitly references a file by name.
const MENTIONED_FILE = /\.(?:png|jpe?g|webp|bmp|gif|tiff?|svg|pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|epub|csv|tsv|txt|md|markdown|json|ipynb|zip|7z|rar|gz|tgz|tar|mp3|wav|m4a|mp4|webm|mov|ogg|html?|xml|ya?ml|py|js|mjs|cjs|ts|tsx|jsx|sh|css|sql|tex|log|toml|ini)$/i

// Recursive, bounded file listing. Deliverables routinely land in subfolders
// (workspace/portal-lecture-slides/<course>/<file>), which a flat readdir missed
// entirely — the agent downloaded a file and then watched the user ask for it.
async function walkFiles(root, { maxDepth = WALK_MAX_DEPTH, maxScan = WALK_MAX_SCAN, filter = null } = {}) {
  const out = []
  let scanned = 0
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length) {
    const { dir, depth } = stack.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (++scanned > maxScan) return out
      if (entry.isDirectory()) {
        if (depth >= maxDepth || entry.name.startsWith('.') || WALK_SKIP_DIRS.has(entry.name)) continue
        stack.push({ dir: join(dir, entry.name), depth: depth + 1 })
      } else if (entry.isFile()) {
        if (!filter || filter(entry.name)) out.push(join(dir, entry.name))
      }
    }
  }
  return out
}

// AGENTS.md promises that whatever the agent leaves in workspace/ comes back over
// WhatsApp. This catches files made by tools without requiring the agent to put
// an implementation-specific marker in its reply.
async function collectWorkspaceOutputs(since, already, root = WORKSPACE) {
  const taken = new Set((already || []).map((file) => file.path))
  const paths = await walkFiles(root, { filter: (name) => WORKSPACE_DELIVERABLE.test(name) })
  const fresh = []
  for (const path of paths) {
    if (taken.has(path)) continue
    try {
      const st = await stat(path)
      if (st.isFile() && st.mtimeMs >= since) fresh.push({ path, name: basename(path), at: st.mtimeMs })
    } catch {}
  }
  fresh.sort((a, b) => a.at - b.at)
  return fresh.slice(-MAX_WORKSPACE_OUTPUTS).map(({ path, name }) => ({ path, name }))
}

// Auto-render inline SVG code blocks that the agent dumps as text — convert to PNG files
function extractSvgBlocks(text) {
  const raw = String(text || '')
  const blocks = []
  const seen = new Set()
  const fenceRe = /```(?:svg)?\s*(<svg[\s\S]*?<\/svg>)\s*```/gi
  let m
  while ((m = fenceRe.exec(raw))) {
    const svg = m[1].trim()
    if (!seen.has(svg)) { seen.add(svg); blocks.push({ svg, full: m[0] }) }
  }
  const tagRe = /<svg[\s\S]*?<\/svg>/gi
  while ((m = tagRe.exec(raw))) {
    const svg = m[0].trim()
    if (!seen.has(svg)) { seen.add(svg); blocks.push({ svg, full: m[0] }) }
  }
  return blocks
}

async function renderInlineSvgs(result, outputDir = WORKSPACE) {
  const blocks = extractSvgBlocks(result.text)
  if (!blocks.length) return
  try {
    const sharp = (await import('sharp')).default
    await mkdir(outputDir, { recursive: true })
    await mkdir(DATA_DIR, { recursive: true })
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      const pngName = `rendered-svg-${Date.now()}-${i}.png`
      const pngPath = join(outputDir, pngName)
      try {
        await sharp(Buffer.from(b.svg), { density: 300 }).png().toFile(pngPath)
        result.files.push({ path: pngPath, name: pngName })
        result.text = result.text.replace(b.full, '').trim()
      } catch (err) {
        console.log(new Date().toISOString(), '[brain] inline svg render failed:', err.message)
      }
    }
    result.text = result.text.replace(/\n{3,}/g, '\n\n').trim()
  } catch (err) {
    console.log(new Date().toISOString(), '[brain] svg helper failed:', err.message)
  }
}

async function convertWorkspaceSvgs(files) {
  const out = []
  for (const f of files) {
    if (extname(f.path).toLowerCase() === '.svg') {
      try {
        const svgText = await readFile(f.path, 'utf8')
        const sharp = (await import('sharp')).default
        const pngName = basename(f.path).replace(/\.svg$/i, '.png')
        const pngPath = join(WORKSPACE, pngName)
        // avoid overwrite if png already exists with newer mtime
        await sharp(Buffer.from(svgText), { density: 300 }).png().toFile(pngPath)
        out.push({ path: pngPath, name: pngName })
        // keep original svg too? No — we send PNG only for preview
      } catch (err) {
        console.log(new Date().toISOString(), '[brain] workspace svg convert failed:', f.path, err.message)
        out.push(f)
      }
    } else {
      out.push(f)
    }
  }
  return out
}

function postJson(url, payload, timeoutMs = OPENCODE_TIMEOUT_MS, signal) {
  const body = JSON.stringify(payload)
  return requestBackend(currentBackend(), endpoint(url), { method: 'POST', body, signal, timeoutMs,
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  })
}

// Pull file references out of a reply. Backticked names win because they can
// contain spaces; bare tokens are the fallback. Names are matched against a
// recursive basename index, so `Lab 3 Manual.docx` resolves even when the agent
// only wrote the bare filename and the file sits in a course subfolder.
async function findMentionedFiles(text, { roots = SEARCH_DIRS, allowAbsolute = true } = {}) {
  const raw = String(text || '')
  const refs = []
  const seenRef = new Set()
  const add = (value) => {
    const clean = String(value || '').replace(/[.,;:!?]+$/, '').trim()
    if (!clean || !MENTIONED_FILE.test(clean) || seenRef.has(clean)) return
    seenRef.add(clean)
    refs.push(clean)
  }
  let m
  const backtick = /`([^`\n]+\.(?:[a-z0-9]{1,8}))`/gi
  while ((m = backtick.exec(raw))) add(m[1])
  const bare = /file:\/\/([^\s"'`<>|)]+)|([^\s"'`<>|)]+\.(?:[a-z0-9]{1,8}))\b/gi
  while ((m = bare.exec(raw))) add(m[1] || m[2])
  if (!refs.length) return []

  let index = null
  const basenameIndex = async () => {
    if (index) return index
    index = new Map()
    const dirs = roots.filter(root => root !== ROOT)
    for (const dir of dirs) {
      for (const p of await walkFiles(dir, { filter: (name) => MENTIONED_FILE.test(name) })) {
        const base = basename(p)
        // An ambiguous basename must not select another course's document.
        index.set(base, index.has(base) ? null : p)
      }
    }
    try {
      if (!roots.includes(ROOT)) return index
      for (const name of await readdir(ROOT)) {
        if (MENTIONED_FILE.test(name) && !index.has(name)) index.set(name, join(ROOT, name))
      }
    } catch {}
    return index
  }

  const found = []
  const seenPath = new Set()
  for (const ref of refs) {
    let hit = null
    const clean = ref.replace(/^\.\//, '')
    if (isAbsolute(clean) && allowAbsolute) {
      hit = await stat(clean).then((st) => (st.isFile() ? clean : null)).catch(() => null)
    } else if (!isAbsolute(clean)) {
      for (const dir of roots) {
        const p = resolve(dir, clean)
        if (relative(dir, p).startsWith('..')) continue
        hit = await stat(p).then((st) => (st.isFile() ? p : null)).catch(() => null)
        if (hit) break
      }
      if (!hit) {
        const idx = await basenameIndex()
        const base = basename(clean)
        hit = idx.get(base) || null
        // The agent often names a file without its leading words ("Notebook.ipynb"
        // for "Lab 3 Notebook.ipynb"). Accept a unique whole-word suffix match.
        if (!hit) {
          const matches = []
          for (const [name, path] of idx) {
            if (path && name.endsWith(base) && (name.length === base.length || name[name.length - base.length - 1] === ' ')) {
              matches.push(path)
            }
          }
          if (matches.length === 1) hit = matches[0]
        }
      }
    }
    if (hit && !seenPath.has(hit)) {
      seenPath.add(hit)
      found.push(hit)
    }
    if (found.length >= 3) break
  }
  return found
}

const sessionMaps = new Map()
async function loadSessions() {
  const file = sessionFile()
  if (!sessionMaps.has(file)) sessionMaps.set(file, (async () => {
    try { return JSON.parse(await readFile(file, 'utf8')) } catch { return {} }
  })())
  return sessionMaps.get(file)
}

async function saveSessions() {
  const file = sessionFile()
  const map = await loadSessions()
  await Promise.all([writeJson(file, map), writeJson(`${file}.bak`, map).catch(() => {})])
}

async function ensureSession(chatId) {
  const map = await loadSessions()
  if (map[chatId]) return map[chatId]
  const res = await brainFetch(`${BASE}/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: `whatsapp-${chatId}` }),
  })
  if (!res.ok) throw new Error(`Failed to create opencode session (${res.status})`)
  const { id } = await res.json()
  map[chatId] = id
  await saveSessions()
  return id
}

export async function deleteSession(chatId, backend) {
  if (backend) return withBrainBackend(backend, () => deleteSession(chatId))
  const map = await loadSessions()
  const sid = map[chatId]
  if (sid) {
    await brainFetch(`${BASE}/session/${sid}`, { method: 'DELETE' }).catch(() => {})
    delete map[chatId]
    await saveSessions()
  }
}

// Stash current session for chatId without deleting server session — keeps history for later restore.
// Exports messages to creds/stashed-sessions/<jid>--<ts>.json + .sid.json and removes local mapping.
export async function stashSession(chatId) {
  const map = await loadSessions()
  const sid = map[chatId]
  if (!sid) return null
  try {
    await mkdir(stashDirectory(), { recursive: true })
    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const safeJid = String(chatId).replace(/[^a-zA-Z0-9@_-]/g, '_')
    // Try to capture number for later matching by digits
    let number = ''
    try {
      const lidRaw = await readFile(join(dirname(sessionFile()), 'lid-map.json'), 'utf8')
      const lidMap = JSON.parse(lidRaw || '{}')
      const pn = lidMap[chatId] || ''
      if (pn) number = String(pn).replace(/[^0-9]/g, '')
    } catch {}
    if (!number) {
      // fallback: chatId may be phone jid
      const m = String(chatId).match(/(\d{6,})/)
      if (m) number = m[1]
    }
    try {
      const res = await brainFetch(`${BASE}/session/${sid}/message`)
      if (res.ok) {
        const data = await res.text()
        await writeFile(join(stashDirectory(), `${safeJid}--${ts}.json`), data)
      }
    } catch {}
    await writeFile(join(stashDirectory(), `${safeJid}--${ts}.sid.json`), JSON.stringify({ jid: chatId, sid, at: Date.now(), number }, null, 2))
  } catch (e) {
    console.log(new Date().toISOString(), '[brain] stash failed for', chatId, e.message)
  }
  delete map[chatId]
  await saveSessions()
  return sid
}

// Clear session for unverified users: stash if it was a previously verified session, otherwise just delete mapping.
// Keeps server session alive for restore; unverified users end up with no local mapping → no context.
export async function clearUnverifiedSession(chatId) {
  const map = await loadSessions()
  if (!map[chatId]) return
  await stashSession(chatId)
}

// Restore most recent stashed session for chatId/number if available. Returns sid or null.
export async function restoreStashedSession(chatId, number) {
  const digits = String(number || '').replace(/[^0-9]/g, '')
  try {
    await mkdir(stashDirectory(), { recursive: true })
    const files = await readdir(stashDirectory())
    const sidFiles = files.filter(f => f.endsWith('.sid.json'))
    let candidates = []
    const safeJid = String(chatId).replace(/[^a-zA-Z0-9@_-]/g, '_')
    for (const f of sidFiles) {
      try {
        const content = JSON.parse(await readFile(join(stashDirectory(), f), 'utf8'))
        const matchesJid = content.jid === chatId
        const matchesNumber = digits && content.number && digits === String(content.number).replace(/[^0-9]/g, '')
        const matchesFilename = f.startsWith(safeJid) || (digits && f.includes(digits))
        if (matchesJid || matchesNumber || matchesFilename) {
          const st = await stat(join(stashDirectory(), f))
          candidates.push({ file: f, content, mtime: st.mtimeMs })
        }
      } catch {}
    }
    if (!candidates.length) return null
    candidates.sort((a, b) => b.mtime - a.mtime)
    const best = candidates[0]
    const sid = best.content.sid
    if (!sid) return null
    // Check if server still has it
    try {
      const res = await brainFetch(`${BASE}/session/${sid}`)
      if (res.ok) {
        const map = await loadSessions()
        map[chatId] = sid
        await saveSessions()
        console.log(new Date().toISOString(), '[brain] restored stashed session', chatId, '->', sid)
        return sid
      }
    } catch {}
    // Server lost it — create fresh session (stash remains as backup, history lost)
    console.log(new Date().toISOString(), '[brain] stashed sid not on server, creating fresh for', chatId)
    const map = await loadSessions()
    if (map[chatId]) return map[chatId]
    const nr = await brainFetch(`${BASE}/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: `whatsapp-${chatId}` }) })
    if (nr.ok) {
      const { id } = await nr.json()
      map[chatId] = id
      await saveSessions()
      return id
    }
  } catch (e) {
    console.log(new Date().toISOString(), '[brain] restore failed for', chatId, e.message)
  }
  return null
}

// Long-lived sessions — compact when too large to avoid hallucination
const COMPACT_CONTEXT_TOKENS = Number(process.env.BRAIN_COMPACT_TOKENS || 45000)
const COMPACT_MESSAGE_COUNT = Number(process.env.BRAIN_COMPACT_MESSAGES || 80)
const STALE_TURN_MS = Number(process.env.BRAIN_STALE_TURN_MS || 5 * 60 * 1000)

function activeAssistantMessage(message) {
  const info = message?.info || {}
  return info.role === 'assistant' && info.finish == null && !info.time?.completed && !info.error
}

async function recoverStaleSession(chatId, sid) {
  try {
    const response = await brainFetch(`${BASE}/session/${sid}/message`)
    if (response.status === 404) {
      // A genuinely missing server session needs a new mapping. Unlike a
      // provider 402/403, this read confirms there is no history to preserve.
      await deleteSession(chatId)
      return ensureSession(chatId)
    }
    if (!response.ok) return sid
    const messages = await response.json()
    if (messages.some(m => m.info?.tools?.['*'] === false)) {
      const sr = await brainFetch(`${BASE}/session/${sid}`)
      const permission = sr.ok ? legacyRouterPermissions(await sr.json(), messages) : null
      if (permission) {
        const updated = await brainFetch(`${BASE}/session/${sid}`, {
          method: 'PATCH', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ permission }),
        })
        if (!updated.ok) throw new Error(`Could not restore conversation tools (${updated.status})`)
      }
    }
    const now = Date.now()
    const stale = messages.find((message) => {
      if (!activeAssistantMessage(message)) return false
      const created = Number(message.info?.time?.created || 0)
      return created > 0 && now - created >= STALE_TURN_MS
    })
    if (!stale) return sid
    // Cancel a stranded generation without throwing away this chat's history.
    log('aborting stale opencode turn for', chatId)
    const aborted = await brainFetch(`${BASE}/session/${sid}/abort`, { method: 'POST' })
    if (!aborted.ok) throw new Error(`Could not abort stale turn (${aborted.status})`)
    return sid
  } catch (err) {
    log('stale session check failed:', err.message)
    return sid
  }
}

async function maybeCompactSession(chatId, sid, force = false) {
  try {
    const mr = await brainFetch(`${BASE}/session/${sid}/message`)
    if (!mr.ok) return sid
    const msgs = await mr.json()
    if (!Array.isArray(msgs)) return sid
    let latest = null
    let lastSummaryIndex = -1
    for (let i = msgs.length - 1; i >= 0; i--) {
      const info = msgs[i]?.info || {}
      if (!latest && (info.role || msgs[i]?.role) === 'assistant' && info.time?.completed) latest = msgs[i]
      if (info.role === 'assistant' && info.summary && info.finish && !info.error) {
        lastSummaryIndex = i
        break
      }
    }
    const total = latest?.info?.tokens?.total || 0
    const activeMessageCount = msgs.length - (lastSummaryIndex + 1)
    if (!force && total < COMPACT_CONTEXT_TOKENS && activeMessageCount < COMPACT_MESSAGE_COUNT) return sid
    const model = modelPayload(BRAIN_MODELS[0])
    const res = await postJson(`${BASE}/session/${sid}/summarize`, {
      providerID: model.providerID,
      modelID: model.modelID,
      auto: true,
    })
    if (res.ok) {
      log('compacted', chatId, `(${activeMessageCount} msgs, ${total} tokens)`)
    } else {
      log('compact failed for', chatId, `(${res.status})`, (await res.text()).slice(0, 200))
    }
    return sid
  } catch (e) {
    log('compact check failed:', e.message)
    return sid
  }
}

export function imagePart(filePath) {
  // opencode serve rejects {type:"image"} for inputs — images go in as files.
  return filePart(filePath)
}

const FILE_MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

export function filePart(filePath) {
  const mime = FILE_MIME_BY_EXT[extname(filePath).toLowerCase()] || 'application/octet-stream'
  return { type: 'file', url: `file://${filePath}`, mime }
}

function textPart(text) {
  return { type: 'text', text }
}

function log(...args) {
  console.log(new Date().toISOString(), '[brain]', ...args)
}

function infoError(info) {
  if (!info?.error) return ''
  return info.error.message || info.error.data?.message || String(info.error)
}

// The brain emits a text part for every step it takes, so a turn with tool calls
// arrives as ["on it", "checking now", "<the actual answer>"]. Concatenating all
// of them is what made replies read like a running commentary. Only the text the
// model wrote after its last tool call is the answer; everything before it is
// narration the user never asked for. A turn with no tools has nothing to strip.
function answerParts(outParts) {
  let lastTool = -1
  for (let i = 0; i < outParts.length; i++) {
    const t = outParts[i]?.type
    if (t === 'tool' || t === 'tool-invocation' || t === 'tool-result') lastTool = i
  }
  if (lastTool < 0) return outParts
  const tail = outParts.slice(lastTool + 1)
  // Pre-tool text is narration even when the provider never finishes. Passing
  // it back as the answer is how "checking now" became an apparent result.
  return tail
}

// Scheduled work can arrive while an incoming message is still using this
// session. Serialize at the brain boundary too, not just in the chat handler.
const pendingTurns = new Map()
const activeTurns = new Map()
function cancelled() {
  return Object.assign(new Error('Turn cancelled by the requester'), { kind: 'cancelled' })
}

export async function abortTurn(chatId, owner) {
  const active = activeTurns.get(`${chatId}:${owner}`)
  if (!active || active.owner !== owner) return false
  const cancellation = active.sid ? (async () => {
    const response = await withBrainBackend(active.backend, () => brainFetch(`${BASE}/session/${active.sid}/abort`, { method: 'POST' }))
    if (!response.ok) throw new Error('The server did not confirm cancellation')
  })() : Promise.resolve()
  active.cancelling = cancellation
  active.controller.abort()
  await cancellation
  return true
}

export async function ask(chatId, parts, retried = false, models = null, owner = '', options = {}) {
  const backend = Object.hasOwn(options, 'backend') ? options.backend : await ensureTenant(owner, chatId)
  const key = `${chatId}:${owner}`
  const previous = pendingTurns.get(key) || Promise.resolve()
  const controller = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
  const active = { owner, controller, sid: null, backend }
  const next = previous.catch(() => {}).then(async () => {
    if (signal.aborted) throw cancelled()
    activeTurns.set(key, active)
    try {
      return await withBrainBackend(backend, () => askTurn(chatId, parts, retried, models, owner, { ...options, backend, signal, active }))
    } finally {
      if (active.cancelling) await active.cancelling.catch(() => {})
      if (activeTurns.get(key) === active) activeTurns.delete(key)
    }
  })
  pendingTurns.set(key, next)
  next.finally(() => { if (pendingTurns.get(key) === next) pendingTurns.delete(key) }).catch(() => {})
  return next
}

async function askTurn(chatId, parts, retried = false, models = null, owner = '', options = {}) {
  const turnStartedAt = Date.now()
  if (options.backend?.isolated) parts = await importParts(options.backend, parts)
  let sid = await ensureSession(chatId)
  sid = await recoverStaleSession(chatId, sid)
  // Long-lived: compact if session grew too large before asking
  sid = await maybeCompactSession(chatId, sid)
  // Per-user Portal isolation: the caller's own portal-<digits>_* tools stay
  // enabled, every other user's are disabled server-side for this turn.
  const portalTools = options.backend?.isolated ? null : await portal.toolMapFor(owner)
  if (options.signal?.aborted) throw cancelled()
  if (options.active) options.active.sid = sid
  if (options.onSession) await options.onSession(sid)

  // HTTP success can still contain a provider error in info.error. Both
  // forms must traverse the same fallback ladder without deleting history.
  const ladder = modelsForParts(parts, Array.isArray(models) && models.length ? models : BRAIN_MODELS)
  let body = null
  let failKind = 'transient'
  let failWhy = 'opencode request failed'
  for (let attempt = 0; attempt < ladder.length; attempt++) {
    if (options.signal?.aborted) throw cancelled()
    const modelUsed = ladder[attempt]
    let status = 0
    let message = ''
    let reqErr = null
    let hadToolCalls = false
    const attemptStartedAt = Date.now()
    try {
      const payload = { parts, model: modelPayload(modelUsed, options) }
      if (options.system) payload.system = options.system
      if (options.agent) payload.agent = options.agent
      // Free OpenCode models require the normal agent harness. Keep its real
      // tools available, with the same per-user isolation on every turn.
      if (portalTools) payload.tools = portalTools
      const res = await postJson(`${BASE}/session/${sid}/message`, payload, OPENCODE_TIMEOUT_MS, options.signal)
      status = res.status
      if (res.ok) {
        const candidate = await res.json()
        if (!candidate.info?.error) {
          body = candidate
          break
        }
        status = candidate.info.error.data?.statusCode || candidate.info.error.statusCode || 0
        message = infoError(candidate.info)
        hadToolCalls = (candidate.parts || []).some(p => ['tool', 'tool-invocation', 'tool-result'].includes(p.type))
      } else {
        message = await res.text()
      }
    } catch (err) {
      reqErr = err
      message = err.message
    }
    if (options.signal?.aborted) throw cancelled()
    failKind = classifyFailure(status, message, reqErr)
    failWhy = `opencode failed${status ? ` (${status})` : ''}: ${message.slice(0, 200)}`
    log('ask attempt', attempt + 1, `(${modelUsed})`, 'failed:', failKind, '-', failWhy.slice(0, 160))
    // OpenCode can return only the last assistant step. Earlier steps in this
    // same request may already have called tools, even if the final one failed.
    if (!hadToolCalls && !reqErr?.requestSent && failKind !== 'fatal') {
      try {
        const history = await brainFetch(`${BASE}/session/${sid}/message`)
        if (!history.ok) hadToolCalls = true
        else {
          const messages = await history.json()
          hadToolCalls = messages.some(m => Number(m.info?.time?.created) >= attemptStartedAt &&
            (m.parts || []).some(p => ['tool', 'tool-invocation', 'tool-result'].includes(p.type)))
        }
      } catch { hadToolCalls = true }
    }
    // An action may already have succeeded before the provider failed. Do not
    // replay that request on another model and risk doing it twice.
    if (hadToolCalls || reqErr?.requestSent) { failKind = 'partial'; break }
    if (failKind === 'fatal' || failKind === 'context') break
    if (attempt + 1 < ladder.length && failKind !== 'provider') {
      await new Promise(r => setTimeout(r, failKind === 'ratelimit' ? 3000 : 1500))
    }
  }

  if (!body) {
    if (failKind === 'context' && !retried) {
      log('context limit hit, compacting and retrying', chatId)
      await maybeCompactSession(chatId, sid, true)
      return askTurn(chatId, parts, true, models, owner, options)
    }
    // Billing/auth/model availability failures belong to the provider, not
    // the conversation. Preserve the session even if every fallback fails.
    const err = new Error(failWhy)
    err.kind = failKind
    throw err
  }
  const info = body.info || {}
  if (options.signal?.aborted) throw cancelled()
  const outParts = body.parts || []
  log('completion', chatId, 'finish:', info.finish, 'tokens:', JSON.stringify(info.tokens || {}))

  const truncated = info.finish === 'length'
  if (truncated && !retried) {
    log('truncated completion (finish:', info.finish + '), continuing')
    const tail = await askTurn(chatId, [textPart('[Your previous reply was cut off mid-message. Finish the answer using the results already in this conversation. Do not repeat any completed action or tool call.]')], true, models, owner, options)
    const cur = { text: '', images: [], files: [] }
    for (const p of answerParts(outParts)) {
      if (p.type === 'text' && p.text) {
        if (cur.text) cur.text += '\n'
        cur.text += p.text.trim()
      }
    }
    return { text: (cur.text ? cur.text + '\n' : '') + tail.text, images: tail.images, files: tail.files }
  }

  const result = { text: '', images: [], files: [] }
  // Narration is dropped, but attachments the turn produced along the way are
  // still the user's — collect those from every part.
  for (const p of answerParts(outParts)) {
    if (p.type === 'text' && p.text) {
      if (result.text) result.text += '\n'
      result.text += p.text.trim()
    }
  }
  for (const p of outParts) {
    if (p.type === 'image' && p.url) result.images.push(p.url)
    else if (p.type === 'file' && p.path) {
      const path = options.backend?.isolated ? await hostPath(options.backend, p.path) : p.path
      result.files.push({ path, name: basename(path) })
    }
  }
  result.images = result.images.filter(url => !options.backend?.isolated || url.startsWith('data:')).slice(0, 1)
  result.text = result.text.replace(/\n{3,}/g, '\n\n').trim()
  // A chat reply must not pick up files produced by a concurrent worker.
  if (options.chatOnly) {
    if (!result.text) throw Object.assign(new Error('No conversation reply returned'), { kind: 'empty' })
    return { text: result.text, images: [], files: [], ...(options.backend?.isolated ? { isolated: true } : {}) }
  }
  const manifest = attachmentManifest(result.text)
  result.text = manifest.text
  for (const reference of manifest.paths) {
    const path = options.backend?.isolated ? await hostPath(options.backend, reference) : reference
    const st = await stat(path)
    if (!st.isFile()) throw new Error('Requested attachment is not a file')
    result.files.push({ path, name: basename(path) })
  }
  const mentioned = await findMentionedFiles(result.text, options.outputDir
    ? { roots: [options.outputDir], allowAbsolute: false } : undefined)
  for (const path of mentioned) {
    if (!result.files.some((f) => f.path === path)) {
      result.files.push({ path, name: basename(path) })
    }
  }
  // Inline SVG -> PNG rendering (if agent dumped <svg> code)
  if (!options.backend?.isolated) await renderInlineSvgs(result, options.outputDir)
  let produced = options.collectWorkspace === false ? [] : await collectWorkspaceOutputs(turnStartedAt, result.files, options.outputDir || options.backend?.workspace)
  if (produced.length) {
    log('delivering workspace output(s):', produced.map((file) => file.name).join(', '))
    if (!options.backend?.isolated) produced = await convertWorkspaceSvgs(produced)
    result.files.push(...produced)
  }
  // Also convert any .svg files that came via mention or earlier
  if (!options.backend?.isolated) result.files = await convertWorkspaceSvgs(result.files)
  // Deduplicate files by path
  const seenPaths = new Set()
  result.files = result.files.filter(f => {
    if (seenPaths.has(f.path)) return false
    seenPaths.add(f.path)
    return true
  })
  if (options.backend?.isolated) {
    result.files = await Promise.all(result.files.map(file => exportFile(options.backend, file)))
    result.isolated = true
  }
  if (!result.text && !result.files.length && !result.images.length) {
    const error = new Error('No final answer or deliverable returned')
    error.kind = 'empty'
    throw error
  }
  return result
}

export { textPart, answerParts, collectWorkspaceOutputs, findMentionedFiles }
