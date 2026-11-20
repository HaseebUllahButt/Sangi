import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DIRS, LIMITS, YTDLP } from './config.js'
import { scoped } from './log.js'

// YouTube link in, MP3 file out, with yt-dlp. The owner pastes a link on
// WhatsApp and gets the audio back without waiting for the brain.

const log = scoped('youtube')

const LINK = /https?:\/\/(?:(?:www\.|m\.|music\.)?youtube\.com\/(?:watch\?\S*?v=|shorts\/|live\/)|youtu\.be\/)[\w-]{11}\S*/i
// Words that may come with the link and still mean "just give me the audio".
const FILLER = new Set('mp3 audio song music download gaana gana bhejo bhej do de send please pls plz give me this it the a an as to into in of and convert make chahiye karo kar'.split(' '))

// The link when the message is only a YouTube link (plus words like "mp3"),
// else null. A link inside a real question goes to the brain.
export function audioRequest(text) {
  const t = String(text || '').trim()
  const link = t.match(LINK)?.[0]
  if (!link) return null
  const words = t.replace(link, ' ').toLowerCase().split(/[\s,.!?]+/).filter(Boolean)
  return words.every((w) => FILLER.has(w)) ? link : null
}

const GEO = /not (made this video )?available in your country|geo.?restrict|blocked it in your country/i
const BOT = /not a bot|sign in to confirm/i
const FINAL = /private video|confirm your age|age.restricted|unavailable|removed|does not exist|is live|premiere/i

function ytdlp(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(YTDLP.bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || err?.message || '') })
    })
  })
}

function reason(stderr) {
  const e = String(stderr)
  if (/ENOENT|not found/i.test(e) && !/ERROR:/.test(e)) return 'yt-dlp is not installed on the bot machine'
  if (/private video/i.test(e)) return 'that video is private'
  if (GEO.test(e)) return 'that video is blocked in this country'
  if (/confirm your age|age.restricted/i.test(e)) return 'that video is age restricted'
  if (/not a bot|sign in/i.test(e)) return 'YouTube blocked the download'
  if (/unavailable|removed|does not exist/i.test(e)) return 'that video is not available'
  if (/live event|is live|premiere/i.test(e)) return 'that is a live stream, not a finished video'
  if (/timed out|SIGTERM|killed/i.test(e)) return 'the download took too long'
  const last = e.split('\n').filter((l) => /ERROR/.test(l)).pop() || e.trim().split('\n').pop() || 'unknown error'
  return last.replace(/^.*ERROR:\s*(\[[^\]]*\]\s*)?(\S+:\s*)?/, '').slice(0, 160)
}

async function download(url, folder, proxy = YTDLP.proxy) {
  const args = [
    '--js-runtimes', `node:${process.execPath}`,
    '--no-playlist', '--no-progress', '--no-warnings',
    '--match-filter', '!is_live',
    '-x', '--audio-format', 'mp3', '--audio-quality', YTDLP.quality,
    '--embed-metadata', '--write-info-json', '--write-thumbnail',
    '-o', join(folder, '%(title).90B.%(ext)s'),
  ]
  if (proxy) args.push('--proxy', proxy)
  return ytdlp([...args, url], YTDLP.timeoutMs)
}

// Puts a user name in a socks proxy link, unless it has one.
function withName(proxy, name) {
  try {
    const u = new URL(proxy)
    if (!u.protocol.startsWith('socks') || u.username) return proxy
    u.username = name
    u.password = 'x'
    return u.toString().replace(/\/$/, '')
  } catch {
    return proxy
  }
}

let chain = Promise.resolve()

// Downloads one link as MP3. Returns { file, name } or throws with a short,
// plain reason. One download runs at a time.
export function toMp3(url) {
  const job = chain.then(() => run(url))
  chain = job.catch(() => {})
  return job
}

// Keep completed downloads for two days. Never remove a queued upload.
async function pruneDownloads() {
  const pending = new Set()
  try {
    for (const entry of await readdir(DIRS.outbox)) {
      if (!entry.endsWith('.json')) continue
      try { const rec = JSON.parse(await readFile(join(DIRS.outbox, entry), 'utf8')); if (rec.path) pending.add(rec.path) } catch { return }
    }
  } catch (err) { if (err.code !== 'ENOENT') return }
  for (const entry of await readdir(DIRS.downloads, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !/^yt-\d+-[a-z0-9]+$/.test(entry.name)) continue
    const folder = join(DIRS.downloads, entry.name)
    if ([...pending].some((path) => path.startsWith(`${folder}/`))) continue
    const info = await stat(folder).catch(() => null)
    if (info && Date.now() - info.mtimeMs >= 2 * 24 * 60 * 60 * 1000) await rm(folder, { recursive: true, force: true })
  }
}

async function run(url) {
  await pruneDownloads().catch((err) => log('old download cleanup failed:', err.message))
  const folder = join(DIRS.downloads, `yt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
  await mkdir(folder, { recursive: true })
  let r = await download(url, folder)
  if (!r.ok && (GEO.test(r.err) || BOT.test(r.err)) && YTDLP.geoProxy) {
    // Blocked where this machine is: go out through another country. With Tor,
    // a new name gives a new path, so the second try comes out elsewhere.
    for (let i = 0; i < 2 && !r.ok && (GEO.test(r.err) || BOT.test(r.err)); i++) {
      log('blocked here, trying the other proxy:', reason(r.err))
      r = await download(url, folder, withName(YTDLP.geoProxy, `sangi${Date.now()}${i}`))
    }
  } else if (!r.ok && !/ENOENT/.test(r.err) && !FINAL.test(r.err)) {
    // YouTube changes often and an old yt-dlp breaks. Update once and retry.
    log('download failed, updating yt-dlp and trying again:', reason(r.err))
    const u = await ytdlp(['-U'], 120_000)
    log('update:', (u.out || u.err).trim().split('\n').pop())
    r = await download(url, folder)
  }
  const name = (await readdir(folder).catch(() => [])).find((f) => f.endsWith('.mp3'))
  if (!r.ok || !name) {
    await rm(folder, { recursive: true, force: true })
    if (r.ok) throw new Error('that video has no audio I could get')
    throw new Error(reason(r.err))
  }
  const file = join(folder, name)
  try {
    // This module is loaded per download so metadata changes can go live.
    const url = new URL('./song-metadata.js', import.meta.url)
    const version = (await stat(url)).mtimeMs
    const { enrichSong } = await import(`${url.href}?v=${version}`)
    await enrichSong(file, folder)
  } catch (err) { log('metadata unavailable:', err.message) }
  const { size } = await stat(file)
  if (size > LIMITS.maxFile) {
    await rm(folder, { recursive: true, force: true })
    throw new Error(`the MP3 is ${Math.round(size / 1024 / 1024)} MB, too big for WhatsApp`)
  }
  return { file, name, folder }
}

export const cleanup = (folder) => rm(folder, { recursive: true, force: true }).catch(() => {})
