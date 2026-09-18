import { writeFile, readFile } from 'node:fs/promises'
import { basename, join, extname } from 'node:path'
import { DIRS } from './config.js'
import { sendText } from './messaging.js'
import { queueMedia } from './outbox.js'
import { log } from './log.js'

// --- SVG auto-render support: detect raw <svg> code dumped as text and render to PNG ---

function extractSvgBlocks(text) {
  const raw = String(text || '')
  const blocks = []
  const seen = new Set()
  // Fenced code blocks containing SVG
  const fenceRe = /```(?:svg)?\s*(<svg[\s\S]*?<\/svg>)\s*```/gi
  let m
  while ((m = fenceRe.exec(raw))) {
    const svg = m[1].trim()
    if (!seen.has(svg)) { seen.add(svg); blocks.push({ svg, full: m[0] }) }
  }
  // Raw SVG tags (including those already captured — deduped)
  const tagRe = /<svg[\s\S]*?<\/svg>/gi
  while ((m = tagRe.exec(raw))) {
    const svg = m[0].trim()
    if (!seen.has(svg)) { seen.add(svg); blocks.push({ svg, full: m[0] }) }
  }
  return blocks
}

async function renderSvgToPng(svgText, destName) {
  const dest = join(DIRS.downloads, destName || `svg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`)
  try {
    const sharp = (await import('sharp')).default
    // sharp can rasterize SVG directly
    await sharp(Buffer.from(svgText), { density: 300 }).png().toFile(dest)
    return dest
  } catch (err) {
    // Fallback: try writing SVG and using chromium screenshot if sharp fails
    log('sharp svg render failed:', err.message)
    try {
      const svgPath = dest.replace(/\.png$/, '.svg')
      await writeFile(svgPath, svgText)
      const sharp2 = (await import('sharp')).default
      await sharp2(Buffer.from(svgText)).png().toFile(dest)
      return dest
    } catch (e2) {
      throw e2
    }
  }
}

async function svgFilesToPng(files) {
  const out = []
  for (const f of files || []) {
    if (extname(f.path).toLowerCase() === '.svg' || extname(f.name).toLowerCase() === '.svg') {
      try {
        const svgText = await readFile(f.path, 'utf8')
        const pngPath = await renderSvgToPng(svgText, basename(f.path).replace(/\.svg$/i, '.png'))
        out.push({ path: pngPath, name: basename(pngPath) })
      } catch (err) {
        log('svg file render failed', f.path, err.message)
        // keep original svg as fallback (WhatsApp won't preview it but at least it's something)
        out.push(f)
      }
    } else {
      out.push(f)
    }
  }
  return out
}

// Turns an agent result into actual WhatsApp messages.

const LANDING_PAGE_RE = /\b(?:landing\s+pages?|web\s*pages?|websites?)\b/i
const EXPLICIT_FILE_RE = /(?:\b(?:send|give|share|download|attach|export|show|provide|include)\b.{0,60}\b(?:html|source|code|file)\b|\b(?:html|source|code|file)\s+(?:file|attachment)\b)/i
const URL_RE = /https?:\/\/[^\s<>'"`]+/gi
const PREVIEW_HOST_RE = /(?:trycloudflare\.com|vercel\.app|netlify\.app|pages\.dev|github\.io|surge\.sh)$/i

// A landing page is normally useful as a live preview, not as a source-file
// attachment. Explicit requests for HTML/source still use the normal delivery
// path.
export function wantsLandingPageLink(text) {
  const value = String(text || '').trim()
  return LANDING_PAGE_RE.test(value) && !EXPLICIT_FILE_RE.test(value)
}

function publicUrls(text) {
  const found = []
  const seen = new Set()
  for (const raw of String(text || '').match(URL_RE) || []) {
    const value = raw.replace(/[),.;!?]+$/, '')
    let parsed
    try {
      parsed = new URL(value)
    } catch {
      continue
    }
    const host = parsed.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1' || host.endsWith('.local')) continue
    if (seen.has(value)) continue
    seen.add(value)
    found.push({ value, score: PREVIEW_HOST_RE.test(host) ? 2 : 1 })
  }
  return found.sort((a, b) => b.score - a.score).map(({ value }) => value)
}

export function landingPageLink(text) {
  return publicUrls(text)[0] || ''
}

async function materialise(url) {
  if (url.startsWith('data:')) {
    const match = /^data:([^;,]+);base64,(.+)$/.exec(url)
    if (!match) throw new Error('malformed data url')
    const ext = (match[1].split('/')[1] || 'png').split('+')[0]
    const path = join(DIRS.downloads, `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`)
    await writeFile(path, Buffer.from(match[2], 'base64'))
    return { path, name: basename(path) }
  }
  if (url.startsWith('http://') || url.startsWith('https://')) {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`fetch failed ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    const ct = res.headers.get('content-type') || ''
    let ext = 'png'
    if (ct.includes('jpeg') || ct.includes('jpg')) ext = 'jpg'
    else if (ct.includes('webp')) ext = 'webp'
    else if (ct.includes('png')) ext = 'png'
    else {
      const m = url.split('?')[0].match(/\.([a-z0-9]+)$/i)
      if (m) ext = m[1].toLowerCase()
    }
    const path = join(DIRS.downloads, `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`)
    await writeFile(path, buf)
    return { path, name: basename(path) }
  }
  const path = url.replace(/^file:\/\//, '')
  return { path, name: path.split('/').pop() || `image-${Date.now()}.png` }
}

export async function deliver(jid, out, quoted, { linkOnly = false } = {}) {
  if (linkOnly) {
    const link = landingPageLink(out.text)
    await sendText(jid, link || 'I made the landing page, but there is no public link yet.', quoted)
    return
  }

  // SVG handling: render any inline SVG code to PNG and also convert .svg files
  let textToSend = String(out.text || '')
  const svgPngItems = []
  try {
    const blocks = extractSvgBlocks(textToSend)
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      try {
        const pngPath = await renderSvgToPng(b.svg, `render-svg-${Date.now()}-${i}.png`)
        svgPngItems.push({ path: pngPath, name: basename(pngPath) })
        // Remove the raw SVG code from the text to avoid dumping code in chat
        textToSend = textToSend.replace(b.full, '').trim()
      } catch (err) {
        log('inline svg render failed:', err.message)
      }
    }
    // Clean up empty fenced blocks leftover and excessive blank lines
    textToSend = textToSend.replace(/\n{3,}/g, '\n\n').trim()
    // If text was ONLY svg, leave a friendly caption instead of empty
    if (!textToSend && svgPngItems.length) textToSend = 'Here is your rendered image:'
  } catch (err) {
    log('svg extraction failed:', err.message)
  }

  const processedFiles = await svgFilesToPng(out.files)

  if (!textToSend && out.images.length === 0 && processedFiles.length === 0 && svgPngItems.length === 0) {
    await sendText(jid, 'Done.', quoted)
    return
  }

  if (textToSend) await sendText(jid, textToSend, quoted)
  else if (svgPngItems.length || processedFiles.length || out.images.length) {
    // still need to send something if text became empty but we have images - send caption
    // textToSend already has fallback above; this is extra safety
  }

  const items = [...svgPngItems]
  for (const url of out.images) {
    try {
      items.push(await materialise(url))
    } catch (err) {
      log('image prepare failed:', err.message)
      await sendText(jid, `(Could not prepare an image: ${err.message})`, quoted)
    }
  }
  for (const file of processedFiles) items.push({ path: file.path, name: file.name })

  const sent = new Set()
  for (const item of items) {
    if (sent.has(item.path)) continue
    sent.add(item.path)
    await queueMedia(jid, item.path, item.name)
  }
}
