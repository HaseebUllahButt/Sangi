import { readFile, readdir, writeFile, rename, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import NodeID3 from 'node-id3'
import sharp from 'sharp'

const clean = (s) => String(s || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const untangle = (s) => String(s || '').replace(/\s*\([^)]*(?:official|audio|video|lyrics|visuali[sz]er)[^)]*\)\s*/ig, ' ').replace(/\s*\[[^\]]*(?:official|audio|video|lyrics|visuali[sz]er)[^\]]*\]\s*/ig, ' ').trim()

export function songIdentity(info) {
  let title = untangle(info.track || info.title)
  let artist = String(info.artist || '').trim()
  const parts = title.split(/\s+[–—-]\s+/, 2)
  if (!artist && parts.length === 2) { artist = parts[0].trim(); title = parts[1].trim() }
  if (!artist && /\s+-\s+Topic$/i.test(info.channel || info.uploader || '')) artist = String(info.channel || info.uploader).replace(/\s+-\s+Topic$/i, '').trim()
  return { title, artist, duration: Number(info.duration) || 0, album: String(info.album || '').trim() }
}

async function matchingLyrics({ artist, title, duration }) {
  if (!artist || !title) return null
  const url = new URL('https://lrclib.net/api/search')
  url.searchParams.set('artist_name', artist)
  url.searchParams.set('track_name', title)
  const response = await fetch(url, { headers: { 'User-Agent': 'Sangi/1.0 (personal song helper)', accept: 'application/json' }, signal: AbortSignal.timeout(10000) })
  if (!response.ok || Number(response.headers.get('content-length') || 0) > 1_000_000) return null
  const rows = await response.json()
  if (!Array.isArray(rows)) return null
  const candidates = rows.filter((x) => clean(x.artistName) === clean(artist) && clean(x.trackName) === clean(title) && typeof x.plainLyrics === 'string' && x.plainLyrics.length > 0 && x.plainLyrics.length <= 20000)
  if (duration) candidates.sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration))
  const match = candidates[0]
  if (!match || (duration && Math.abs(match.duration - duration) > 8)) return null
  return match.plainLyrics
}

// Best effort: never stop a successful audio download if cover or lyrics fail.
export async function enrichSong(file, folder) {
  const name = basename(file, '.mp3')
  const infoFile = join(folder, `${name}.info.json`)
  let info
  try { info = JSON.parse(await readFile(infoFile, 'utf8')) } catch { return { cover: false, lyrics: false } }
  const identity = songIdentity(info)
  const tags = {}
  if (identity.title) tags.title = identity.title
  if (identity.artist) tags.artist = identity.artist
  if (identity.album) tags.album = identity.album
  let cover = false, lyrics = false
  try {
    const image = (await readdir(folder)).find((x) => x.startsWith(`${name}.`) && /\.(jpe?g|png|webp)$/i.test(x))
    if (image) {
      const imageBuffer = await sharp(join(folder, image), { limitInputPixels: 40_000_000 }).resize(900, 900, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()
      tags.image = { mime: 'image/jpeg', type: { id: 3 }, description: 'Cover', imageBuffer }
      cover = true
    }
  } catch {}
  try {
    const text = await matchingLyrics(identity)
    if (text) { tags.unsynchronisedLyrics = { language: 'eng', text }; lyrics = true }
  } catch {}
  const temp = `${file}.tagging`
  try {
    if (Object.keys(tags).length) {
      const tagged = NodeID3.update(tags, await readFile(file))
      if (!Buffer.isBuffer(tagged)) throw new Error('could not write tags')
      await writeFile(temp, tagged, { mode: 0o600 })
      await rename(temp, file)
    }
  } catch { await unlink(temp).catch(() => {}); return { cover: false, lyrics: false } }
  return { cover, lyrics }
}
