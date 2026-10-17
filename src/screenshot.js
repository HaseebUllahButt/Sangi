import { execFile } from 'node:child_process'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DIRS } from './config.js'
import { log } from './log.js'

const CHROMIUM = '/usr/bin/chromium-browser'
const SCREENSHOT_TIMEOUT_MS = 25000
const VIEWPORT = '1280,900'

function isPrivateHost(host) {
  const h = host.toLowerCase()
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0') return true
  if (h.startsWith('192.168.')) return true
  if (h.startsWith('10.')) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  if (h.endsWith('.local')) return true
  if (h === '100.79.5.35') return true // tailscale of this host
  return false
}

function screenshotCandidates(text) {
  const re = /https?:\/\/[^\s<>'"`]+/gi
  const seen = new Set()
  const out = []
  for (const raw of String(text || '').match(re) || []) {
    const url = raw.replace(/[),.;!?]+$/, '')
    if (seen.has(url)) continue
    seen.add(url)
    try {
      const parsed = new URL(url)
      // only http/https
      if (!['http:', 'https:'].includes(parsed.protocol)) continue
      out.push(url)
    } catch {}
  }
  return out
}

export function wantsScreenshot(text) {
  const t = String(text || '')
  const urls = screenshotCandidates(t)
  if (urls.length === 0) return false
  const lower = t.toLowerCase()
  const hasRenderKeyword = /(render|screenshot|capture|preview|image|picture|shot)/i.test(lower)
  // If it's a private/local URL, always treat as screenshot request (user can't open it otherwise)
  const hasPrivate = urls.some(u => {
    try { return isPrivateHost(new URL(u).hostname) } catch { return false }
  })
  if (hasPrivate) return true
  if (hasRenderKeyword) return true
  // Bare URL alone (just the link with little other text) -> screenshot it
  const stripped = t.trim().replace(/https?:\/\/[^\s]+/gi, '').trim()
  if (stripped.length < 20 && urls.length === 1) return true
  return false
}

async function tryChromium(url, dest) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--hide-scrollbars',
      `--window-size=${VIEWPORT}`,
      `--screenshot=${dest}`,
      url,
    ]
    const child = execFile(CHROMIUM, args, { timeout: SCREENSHOT_TIMEOUT_MS }, (err) => {
      if (err) reject(err)
      else resolve(dest)
    })
    // hard timeout
    setTimeout(() => {
      try { child.kill() } catch {}
    }, SCREENSHOT_TIMEOUT_MS + 2000)
  })
}

function alternateUrls(url) {
  // For 192.168.10.35 / 10.0.0.72 / tailscale IPs that may map to local helm on 127.0.0.1
  try {
    const u = new URL(url)
    const host = u.hostname
    const port = u.port
    // If host is the user's LAN IP for this machine, try 127.0.0.1
    const localEquivalents = ['192.168.10.35', '10.0.0.72', '100.79.5.35']
    if (localEquivalents.includes(host)) {
      const alt = new URL(url)
      alt.hostname = '127.0.0.1'
      return [url, alt.toString()]
    }
    // If original fails and port is 8787, also try 127.0.0.1:8787
    if (port === '8787' && host !== '127.0.0.1') {
      const alt = new URL(url)
      alt.hostname = '127.0.0.1'
      return [url, alt.toString()]
    }
  } catch {}
  return [url]
}

export async function screenshotUrl(url) {
  await mkdir(DIRS.downloads, { recursive: true })
  const dest = join(DIRS.downloads, `shot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.png`)
  const candidates = alternateUrls(url)
  let lastErr = null
  for (const candidate of candidates) {
    try {
      log('screenshot attempting', candidate)
      await tryChromium(candidate, dest)
      const st = await stat(dest).catch(() => null)
      if (st && st.size > 1000) {
        log('screenshot ok', candidate, st.size)
        return dest
      }
      lastErr = new Error('screenshot produced empty file')
    } catch (e) {
      lastErr = e
      log('screenshot failed for', candidate, e.message)
    }
  }
  throw lastErr || new Error('screenshot failed')
}

export async function screenshotAll(text) {
  const urls = screenshotCandidates(text)
  const targets = urls.filter(u => {
    try {
      const h = new URL(u).hostname
      // prefer private or render-intended; but if wantsScreenshot true we shot all
      return true
    } catch { return false }
  })
  const results = []
  for (const u of targets.slice(0, 3)) {
    try {
      const path = await screenshotUrl(u)
      results.push({ url: u, path, name: `render-${Date.now()}.png` })
    } catch (e) {
      log('screenshotAll failed', u, e.message)
    }
  }
  return results
}
