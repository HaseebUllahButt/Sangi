import { readFile, writeFile, mkdir, stat, readdir } from 'node:fs/promises'
import { join, dirname, basename, isAbsolute, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import https from 'node:https'
import * as moodle from './lib/moodle.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const BASE = process.env.OPENCODE_URL || 'http://127.0.0.1:4096'
const SESSION_FILE = join(__dirname, 'creds', 'wa-sessions.json')
const STASH_DIR = join(__dirname, 'creds', 'stashed-sessions')
const DATA_DIR = join(__dirname, 'downloads')
const WORKSPACE = join(__dirname, 'workspace')
const SEARCH_DIRS = [WORKSPACE, DATA_DIR, __dirname]
const OPENCODE_TIMEOUT_MS = 20 * 60 * 1000
const WORKSPACE_DELIVERABLE = /\.(?:png|jpe?g|webp|bmp|gif|pdf|docx?|xlsx?|csv|txt|zip|mp3|mp4|ogg|svg)$/i
const MAX_WORKSPACE_OUTPUTS = 5

// AGENTS.md promises that whatever the agent leaves in workspace/ comes back over
// WhatsApp. This catches files made by tools without requiring the agent to put
// an implementation-specific marker in its reply.
async function collectWorkspaceOutputs(since, already) {
  const taken = new Set((already || []).map((file) => file.path))
  let names
  try {
    names = await readdir(WORKSPACE)
  } catch {
    return []
  }
  const fresh = []
  for (const name of names) {
    if (!WORKSPACE_DELIVERABLE.test(name)) continue
    const path = join(WORKSPACE, name)
    if (taken.has(path)) continue
    try {
      const st = await stat(path)
      if (st.isFile() && st.mtimeMs >= since) fresh.push({ path, name, at: st.mtimeMs })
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

async function findMentionedFiles(text) {
  const found = []
  const seen = new Set()
  const re = /file:\/\/([^\s"'`<>|)]+)|([^\s"'`<>|)]+\.(?:pdf|png|jpe?g|webp|gif|docx?|xlsx?|csv|txt|zip|mp3|mp4|ogg|html?))\b/gi
  let m
  while ((m = re.exec(text))) {
    const raw = (m[1] || m[2]).replace(/[.,;:!?]+$/, '')
    const candidates = isAbsolute(raw) ? [raw] : SEARCH_DIRS.map((d) => join(d, raw))
    for (const p of candidates) {
      try {
        const st = await stat(p)
        if (st.isFile() && !seen.has(p)) {
          seen.add(p)
          found.push(p)
        }
      } catch {}
    }
  }
  return found.slice(0, 1)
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
async function maybeCompactSession(chatId, sid, owner = '') {
  try {
    const res = await fetch(`${BASE}/session/${sid}`)
    if (!res.ok) return sid
    const info = await res.json()
    const tokens = info.tokens?.input || 0
    const msgCount = info.time ? 0 : 0 // fallback, will fetch messages
    if (tokens < 120000) return sid
    // Fetch messages to summarize oldest half
    const mr = await fetch(`${BASE}/session/${sid}/message`)
    if (!mr.ok) return sid
    const msgs = await mr.json()
    if (!Array.isArray(msgs) || msgs.length < 40) return sid
    const half = Math.floor(msgs.length / 2)
    const old = msgs.slice(0, half)
    const summaryText = old.map(m => (m.parts || []).filter(p=>p.type==='text').map(p=>p.text).join('\n')).join('\n---\n').slice(0, 8000)
    if (!summaryText.trim()) return sid
    // Save summary to knowledge, owned by this chat — only visible to its owner
    // (DM -> that user's digits, group -> the group jid), never to other users.
    try {
      const { put } = await import('./lib/knowledge.js')
      await put({ type: 'summary', key: `${chatId}:${Date.now()}`, value: summaryText.slice(0, 2000), meta: { sid, compacted: half }, owner: chatId })
    } catch {}
    // Create new session with summary seed
    const nr = await fetch(`${BASE}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: `whatsapp-${chatId}` }),
    })
    if (!nr.ok) return sid
    const { id: newId } = await nr.json()
    // Seed new session with compacted summary — same tool gate as the caller,
    // the model still runs a turn on the seed
    const seedTools = await moodle.toolMapFor(owner)
    const seedBody = { parts: [{ type: 'text', text: `[Compacted history — ${half} older messages summarized:]\n${summaryText.slice(0,1500)}` }], model: { providerID: 'opencode', modelID: 'muse-spark-1.2-contributor-free', options: { reasoningEffort: 'high' } } }
    if (seedTools) seedBody.tools = seedTools
    await fetch(`${BASE}/session/${newId}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(seedBody),
    }).catch(()=>{})
    // Update map
    const map = await loadSessions()
    map[chatId] = newId
    await saveSessions()
    // Delete old session
    await fetch(`${BASE}/session/${sid}`, { method: 'DELETE' }).catch(()=>{})
    log('compacted', chatId, `(${msgs.length} msgs, ${tokens} tokens) -> new ${newId}`)
    return newId
  } catch (e) {
    log('compact check failed:', e.message)
    return sid
  }
}

export function imagePart(filePath) {
  return { type: 'image', url: `file://${filePath}` }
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

// Brain: muse spark 1.2 xhigh -> 1.3 xhigh -> big-pickle (quota fallback).
// codex/luna is dead config (empty provider url) and opencode-go needs a Go
// subscription — neither can serve as a real fallback on this box.
const MODEL_PRIMARY = process.env.BRAIN_MODEL || 'muse-spark-1.2-contributor-free'
const MODEL_FALLBACKS = (process.env.BRAIN_FALLBACK_MODELS ||
  'muse-spark-1.3-contributor-free,opencode/big-pickle').split(',').map((s) => s.trim()).filter(Boolean)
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

export async function ask(chatId, parts, retried = false, models = null, owner = '') {
  const turnStartedAt = Date.now() - 1000
  let sid = await ensureSession(chatId)
  // Long-lived: compact if session grew too large before asking
  sid = await maybeCompactSession(chatId, sid, owner)
  // Per-user Moodle isolation: the caller's own moodle-<digits>_* tools stay
  // enabled, every other user's are disabled server-side for this turn.
  const moodleTools = await moodle.toolMapFor(owner)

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
      if (moodleTools) payload.tools = moodleTools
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
      const newSid = await maybeCompactSession(chatId, sid, owner)
      // if compact created new session, retry with it
      if (newSid !== sid) return ask(chatId, parts, true, models, owner)
      await deleteSession(chatId)
      return ask(chatId, parts, true, models, owner)
    }
    // a corrupt session also shows up as request failures — recreate it once,
    // which runs the whole ladder again with a clean session
    if (!retried) {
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
    if (!retried) {
      await deleteSession(chatId)
      return ask(chatId, parts, true, models, owner)
    }
    const err = new Error(`brain error: ${msg.slice(0, 300)}`)
    err.kind = classifyFailure(0, msg)
    throw err
  }

  const truncated = ['length', 'unknown', 'error', 'aborted'].includes(info.finish)
  if (truncated && !retried) {
    log('truncated completion (finish:', info.finish + '), continuing')
    const tail = await ask(chatId, [textPart('[Your previous reply was cut off mid-message. Continue from exactly where you stopped, do not repeat anything.]')], true, models, owner)
    const cur = { text: '', images: [], files: [] }
    for (const p of outParts) {
      if (p.type === 'text' && p.text) {
        if (cur.text) cur.text += '\n'
        cur.text += p.text.trim()
      }
    }
    return { text: (cur.text ? cur.text + '\n' : '') + tail.text, images: tail.images, files: tail.files }
  }

  const result = { text: '', images: [], files: [] }
  for (const p of outParts) {
    if (p.type === 'text' && p.text) {
      if (result.text) result.text += '\n'
      result.text += p.text.trim()
    } else if (p.type === 'image' && p.url) {
      result.images.push(p.url)
    } else if (p.type === 'file' && p.path) {
      result.files.push({ path: p.path, name: basename(p.path) })
    }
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

export { textPart }
