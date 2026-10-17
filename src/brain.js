import { readFile, writeFile, mkdir, stat, readdir } from 'node:fs/promises'
import { join, dirname, basename, isAbsolute, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import https from 'node:https'
import * as portal from './portal.js'

const __dirname = dirname(dirname(fileURLToPath(import.meta.url)))
const BASE = process.env.OPENCODE_URL || 'http://127.0.0.1:4096'
const SESSION_FILE = join(__dirname, 'creds', 'wa-sessions.json')
const STASH_DIR = join(__dirname, 'creds', 'stashed-sessions')
const DATA_DIR = join(__dirname, 'downloads')
// Overridable so tests can point at a scratch directory instead of the live
// workspace, which the running bot scans on every turn.
const WORKSPACE = process.env.WORKSPACE_DIR || join(__dirname, 'workspace')
const SEARCH_DIRS = [WORKSPACE, DATA_DIR, __dirname]
const OPENCODE_TIMEOUT_MS = 20 * 60 * 1000
const MAX_WORKSPACE_OUTPUTS = 8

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
async function collectWorkspaceOutputs(since, already) {
  const taken = new Set((already || []).map((file) => file.path))
  const paths = await walkFiles(WORKSPACE, { filter: (name) => WORKSPACE_DELIVERABLE.test(name) })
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

async function renderInlineSvgs(result) {
  const blocks = extractSvgBlocks(result.text)
  if (!blocks.length) return
  try {
    const sharp = (await import('sharp')).default
    await mkdir(WORKSPACE, { recursive: true })
    await mkdir(DATA_DIR, { recursive: true })
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      const pngName = `rendered-svg-${Date.now()}-${i}.png`
      const pngPath = join(WORKSPACE, pngName)
      try {
        await sharp(Buffer.from(b.svg), { density: 300 }).png().toFile(pngPath)
        result.files.push({ path: pngPath, name: pngName })
        result.text = result.text.replace(b.full, '').trim()
      } catch (err) {
        console.log(new Date().toISOString(), '[brain] inline svg render failed:', err.message)
      }
    }
    result.text = result.text.replace(/\n{3,}/g, '\n\n').trim()
    if (!result.text && result.files.length) result.text = 'Here is your rendered image:'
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

function postJson(url, payload, timeoutMs = OPENCODE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const client = target.protocol === 'https:' ? https : http
    const body = JSON.stringify(payload)
    const req = client.request(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => {
        const status = res.statusCode || 0
        resolve({
          ok: status >= 200 && status < 300,
          status,
          text: async () => text,
          json: async () => JSON.parse(text),
        })
      })
    })
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`OpenCode response timeout after ${Math.round(timeoutMs / 60000)} minutes`))
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

// Pull file references out of a reply. Backticked names win because they can
// contain spaces; bare tokens are the fallback. Names are matched against a
// recursive basename index, so `Lab 3 Manual.docx` resolves even when the agent
// only wrote the bare filename and the file sits in a course subfolder.
async function findMentionedFiles(text) {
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
    const dirs = [WORKSPACE, DATA_DIR]
    for (const dir of dirs) {
      for (const p of await walkFiles(dir, { filter: (name) => MENTIONED_FILE.test(name) })) {
        const base = basename(p)
        if (!index.has(base)) index.set(base, p)
      }
    }
    try {
      for (const name of await readdir(__dirname)) {
        if (MENTIONED_FILE.test(name) && !index.has(name)) index.set(name, join(__dirname, name))
      }
    } catch {}
    return index
  }

  const found = []
  const seenPath = new Set()
  for (const ref of refs) {
    let hit = null
    const clean = ref.replace(/^\.\//, '')
    if (isAbsolute(clean)) {
      hit = await stat(clean).then((st) => (st.isFile() ? clean : null)).catch(() => null)
    } else {
      for (const dir of SEARCH_DIRS) {
        const p = join(dir, clean)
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
            if (name.endsWith(base) && (name.length === base.length || name[name.length - base.length - 1] === ' ')) {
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

let sessionMap = null
async function loadSessions() {
  if (sessionMap) return sessionMap
  try {
    sessionMap = JSON.parse(await readFile(SESSION_FILE, 'utf8'))
  } catch {
    sessionMap = {}
  }
  return sessionMap
}

async function saveSessions() {
  await mkdir(dirname(SESSION_FILE), { recursive: true })
  const tmp = `${SESSION_FILE}.tmp-${process.pid}`
  await writeFile(tmp, JSON.stringify(sessionMap, null, 2) + '\n')
  await writeFile(`${SESSION_FILE}.bak`, JSON.stringify(sessionMap, null, 2) + '\n').catch(() => {})
  const { rename } = await import('node:fs/promises')
  await rename(tmp, SESSION_FILE)
}

async function ensureSession(chatId) {
  const map = await loadSessions()
  if (map[chatId]) return map[chatId]
  const res = await fetch(`${BASE}/session`, {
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

export async function deleteSession(chatId) {
  const map = await loadSessions()
  const sid = map[chatId]
  if (sid) {
    await fetch(`${BASE}/session/${sid}`, { method: 'DELETE' }).catch(() => {})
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
    await mkdir(STASH_DIR, { recursive: true })
    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const safeJid = String(chatId).replace(/[^a-zA-Z0-9@_-]/g, '_')
    // Try to capture number for later matching by digits
    let number = ''
    try {
      const lidRaw = await readFile(join(__dirname, 'creds', 'lid-map.json'), 'utf8')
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
      const res = await fetch(`${BASE}/session/${sid}/message`)
      if (res.ok) {
        const data = await res.text()
        await writeFile(join(STASH_DIR, `${safeJid}--${ts}.json`), data)
      }
    } catch {}
    await writeFile(join(STASH_DIR, `${safeJid}--${ts}.sid.json`), JSON.stringify({ jid: chatId, sid, at: Date.now(), number }, null, 2))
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
    await mkdir(STASH_DIR, { recursive: true })
    const files = await readdir(STASH_DIR)
    const sidFiles = files.filter(f => f.endsWith('.sid.json'))
    let candidates = []
    const safeJid = String(chatId).replace(/[^a-zA-Z0-9@_-]/g, '_')
    for (const f of sidFiles) {
      try {
        const content = JSON.parse(await readFile(join(STASH_DIR, f), 'utf8'))
        const matchesJid = content.jid === chatId
        const matchesNumber = digits && content.number && digits === String(content.number).replace(/[^0-9]/g, '')
        const matchesFilename = f.startsWith(safeJid) || (digits && f.includes(digits))
        if (matchesJid || matchesNumber || matchesFilename) {
          const st = await stat(join(STASH_DIR, f))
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
      const res = await fetch(`${BASE}/session/${sid}`)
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
    const nr = await fetch(`${BASE}/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: `whatsapp-${chatId}` }) })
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
    const response = await fetch(`${BASE}/session/${sid}/message`)
    if (!response.ok) return sid
    const messages = await response.json()
    const now = Date.now()
    const stale = messages.find((message) => {
      if (!activeAssistantMessage(message)) return false
      const created = Number(message.info?.time?.created || 0)
      return created > 0 && now - created >= STALE_TURN_MS
    })
    if (!stale) return sid
    log('discarding stale opencode turn for', chatId)
    await deleteSession(chatId)
    return ensureSession(chatId)
  } catch (err) {
    log('stale session check failed:', err.message)
    return sid
  }
}

async function maybeCompactSession(chatId, sid, force = false) {
  try {
    const mr = await fetch(`${BASE}/session/${sid}/message`)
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
    const model = modelPayload(MODEL_PRIMARY)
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

// Brain: muse spark 1.3 xhigh -> 1.2 xhigh -> big-pickle (quota fallback).
// codex/luna is dead config (empty provider url) and opencode-go needs a Go
// subscription — neither can serve as a real fallback on this box.
const MODEL_PRIMARY = process.env.BRAIN_MODEL || 'muse-spark-1.3-contributor-free'
const MODEL_FALLBACKS = (process.env.BRAIN_FALLBACK_MODELS ||
  'muse-spark-1.2-contributor-free,opencode/big-pickle').split(',').map((s) => s.trim()).filter(Boolean)
const DEFAULT_LADDER = [MODEL_PRIMARY, ...MODEL_FALLBACKS]

const RATE_LIMIT_RE = /rate.?limit|too many|quota|throttl|429/i
const TRANSIENT_RE = /timeout|timed out|econnreset|socket hang|overloaded|unavailable|internal|bad gateway|502|503|504|connection/i
const CONTEXT_RE = /context.*(too|long|large|limit)|token.*limit|max.*tokens|input.*too/i

function classifyFailure(status, body, err) {
  const text = `${body || ''} ${err?.message || ''}`
  if (CONTEXT_RE.test(text)) return 'context'
  if (status === 429 || RATE_LIMIT_RE.test(text)) return 'ratelimit'
  if (status === 408 || status >= 500 || (err && TRANSIENT_RE.test(text))) return 'transient'
  return 'fatal'
}

function modelPayload(modelID) {
  const providerID = modelID.includes('/') ? modelID.split('/')[0] : 'opencode'
  const id = modelID.includes('/') ? modelID.split('/')[1] : modelID
  return {
    providerID,
    modelID: id,
    options: { reasoningEffort: 'xhigh' },
  }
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
  // A turn that ended on a tool call with nothing after it still has to say
  // something, so fall back to the full set rather than delivering silence.
  return tail.some((p) => p.type === 'text' && String(p.text || '').trim()) ? tail : outParts
}

export async function ask(chatId, parts, retried = false, models = null, owner = '') {
  const turnStartedAt = Date.now() - 1000
  let sid = await ensureSession(chatId)
  sid = await recoverStaleSession(chatId, sid)
  // Long-lived: compact if session grew too large before asking
  sid = await maybeCompactSession(chatId, sid)
  // Per-user Portal isolation: the caller's own portal-<digits>_* tools stay
  // enabled, every other user's are disabled server-side for this turn.
  const portalTools = await portal.toolMapFor(owner)

  // Walk the model ladder: rate limits and transient errors move to the next
  // model; fatal errors (e.g. bad request) stop early. Callers (dispatch) can
  // pass their own ladder to pin a sub-agent to a specific model.
  const ladder = Array.isArray(models) && models.length ? models : DEFAULT_LADDER
  let res = null
  let failKind = 'transient'
  let failWhy = 'opencode request failed'
  let modelUsed = ladder[0]
  for (let attempt = 0; attempt < ladder.length; attempt++) {
    modelUsed = ladder[attempt]
    let reqErr = null
    let resBody = ''
    try {
      const payload = { parts, model: modelPayload(modelUsed) }
      if (portalTools) payload.tools = portalTools
      res = await postJson(`${BASE}/session/${sid}/message`, payload)
      resBody = res.ok ? '' : await res.text()
    } catch (err) {
      reqErr = err
      res = null
    }
    if (res && res.ok) break
    failWhy = res
      ? `opencode failed (${res.status}): ${resBody.slice(0, 200)}`
      : `opencode request failed: ${reqErr.message}`
    failKind = classifyFailure(res?.status || 0, resBody, reqErr)
    log('ask attempt', attempt + 1, `(${modelUsed})`, 'failed:', failKind, '-', failWhy.slice(0, 160))
    if (failKind === 'fatal') break
    if (attempt + 1 < ladder.length) {
      await new Promise((r) => setTimeout(r, failKind === 'ratelimit' ? 3000 : 1500))
    }
  }

  if (!res || !res.ok) {
    if (failKind === 'context' && !retried) {
      log('context limit hit, compacting and retrying', chatId)
      await maybeCompactSession(chatId, sid, true)
      return ask(chatId, parts, true, models, owner)
    }
    // A corrupt session also shows up as request failures — recreate it once and
    // run the whole ladder again. A network/rate-limit failure is not the
    // session's fault, though, and recreating it would throw away the entire
    // conversation to no benefit, so those surface as-is.
    const sessionAtFault = failKind === 'fatal' || failKind === 'context'
    if (!retried && sessionAtFault) {
      await deleteSession(chatId)
      return ask(chatId, parts, true, models, owner)
    }
    const err = new Error(failWhy)
    err.kind = failKind
    throw err
  }
  const body = await res.json()
  const info = body.info || {}
  const outParts = body.parts || []
  log('completion', chatId, 'finish:', info.finish, 'error:', infoError(info), 'tokens:', JSON.stringify(info.tokens || {}))

  if (info.error) {
    const msg = infoError(info)
    const kind = classifyFailure(0, msg)
    // Same reasoning as above: only a fatal or context error justifies dropping
    // the session. A transient model error must not cost the user their history.
    if (!retried && (kind === 'fatal' || kind === 'context')) {
      await deleteSession(chatId)
      return ask(chatId, parts, true, models, owner)
    }
    const err = new Error(`brain error: ${msg.slice(0, 300)}`)
    err.kind = kind
    throw err
  }

  const truncated = ['length', 'unknown', 'error', 'aborted'].includes(info.finish)
  if (truncated && !retried) {
    log('truncated completion (finish:', info.finish + '), continuing')
    const tail = await ask(chatId, [textPart('[Your previous reply was cut off mid-message. Continue from exactly where you stopped, do not repeat anything.]')], true, models, owner)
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
    else if (p.type === 'file' && p.path) result.files.push({ path: p.path, name: basename(p.path) })
  }
  result.images = result.images.slice(0, 1)
  result.text = result.text.replace(/\n{3,}/g, '\n\n').trim()
  const mentioned = await findMentionedFiles(result.text)
  for (const path of mentioned) {
    if (!result.files.some((f) => f.path === path)) {
      result.files.push({ path, name: basename(path) })
    }
  }
  // Inline SVG -> PNG rendering (if agent dumped <svg> code)
  await renderInlineSvgs(result)
  let produced = await collectWorkspaceOutputs(turnStartedAt, result.files)
  if (produced.length) {
    log('delivering workspace output(s):', produced.map((file) => file.name).join(', '))
    produced = await convertWorkspaceSvgs(produced)
    result.files.push(...produced)
  }
  // Also convert any .svg files that came via mention or earlier
  result.files = await convertWorkspaceSvgs(result.files)
  // Deduplicate files by path
  const seenPaths = new Set()
  result.files = result.files.filter(f => {
    if (seenPaths.has(f.path)) return false
    seenPaths.add(f.path)
    return true
  })
  return result
}

export { textPart, answerParts, collectWorkspaceOutputs, findMentionedFiles }
