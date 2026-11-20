import { readFile, readdir, writeFile, rename, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import NodeID3 from 'node-id3'
import sharp from 'sharp'

const ffmpeg = promisify(execFile)

const clean = (s) => String(s || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const untangle = (s) => String(s || '').replace(/\s*\([^)]*(?:official|audio|video|lyrics|visuali[sz]er)[^)]*\)\s*/ig, ' ').replace(/\s*\[[^\]]*(?:official|audio|video|lyrics|visuali[sz]er)[^\]]*\]\s*/ig, ' ').trim()
const lookupTitle = (s) => untangle(s).replace(/\s*[|｜]\s*(?:prod(?:uced)?\.?\s*(?:by)?\b).*$/i, '').replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, '').trim()

export function songIdentity(info) {
  let title = untangle(info.track || info.title)
  let artist = String(info.artist || '').trim()
  const parts = title.split(/\s+[–—-]\s+/, 2)
  if (!artist && parts.length === 2) { artist = parts[0].trim(); title = parts[1].trim() }
  else if (parts.length === 2 && clean(parts[0]) === clean(artist)) title = parts[1].trim()
  if (!artist && /\s+-\s+Topic$/i.test(info.channel || info.uploader || '')) artist = String(info.channel || info.uploader).replace(/\s+-\s+Topic$/i, '').trim()
  return { title: lookupTitle(title), artist, duration: Number(info.duration) || 0, album: String(info.album || '').trim() }
}

async function matchingLyrics({ artist, title, duration }) {
  if (!artist || !title) return null
  const url = new URL('https://lrclib.net/api/search')
  url.searchParams.set('q', `${artist} ${title}`)
  const response = await fetch(url, { headers: { 'User-Agent': 'Sangi/1.0 (personal song helper)', accept: 'application/json' }, signal: AbortSignal.timeout(10000) })
  if (!response.ok || Number(response.headers.get('content-length') || 0) > 1_000_000) return null
  const rows = await response.json()
  if (!Array.isArray(rows)) return null
  const candidates = rows.filter((x) => {
    const artists = String(x.artistName || '').split(/\s*(?:,|;|&|\bfeat\.?\b|\bft\.?\b)\s*/i).map(clean)
    return artists.includes(clean(artist)) && clean(lookupTitle(x.trackName)) === clean(title) && typeof x.plainLyrics === 'string' && x.plainLyrics.length > 0 && x.plainLyrics.length <= 20000
  })
  if (duration) candidates.sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration))
  const match = candidates[0]
  if (!match || (duration && Math.abs(match.duration - duration) > 8)) return null
  return match.plainLyrics
}

// Best effort: never stop a successful audio download if cover or lyrics fail.
export async function enrichSong(file, folder) {
  const name = basename(file).replace(/\.[^.]+$/, '')
  const infoFile = join(folder, `${name}.info.json`)
  let info
  try { info = JSON.parse(await readFile(infoFile, 'utf8')) } catch { return { cover: false, lyrics: false } }
  const identity = songIdentity(info)
  const tags = {}
  if (identity.title) tags.title = identity.title
  if (identity.artist) tags.artist = identity.artist
  if (identity.album) tags.album = identity.album
  let cover = false, lyrics = false, imageBuffer = null
  try {
    const image = (await readdir(folder)).find((x) => x.startsWith(`${name}.`) && /\.(jpe?g|png|webp)$/i.test(x))
    if (image) {
      imageBuffer = await sharp(join(folder, image), { limitInputPixels: 40_000_000 }).resize(900, 900, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()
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
    if (/\.mp3$/i.test(file) && Object.keys(tags).length) {
      const tagged = NodeID3.update(tags, await readFile(file))
      if (!Buffer.isBuffer(tagged)) throw new Error('could not write tags')
      await writeFile(temp, tagged, { mode: 0o600 })
      await rename(temp, file)
    } else if (/\.(opus|ogg|m4a)$/i.test(file)) {
      const coverFile = join(folder, '.cover-art.jpg')
      const output = `${file}.tagging.${file.split('.').pop()}`
      try {
        const args = ['-v', 'error', '-nostdin', '-y', '-i', file]
        if (imageBuffer && /\.m4a$/i.test(file)) { await writeFile(coverFile, imageBuffer, { mode: 0o600 }); args.push('-i', coverFile, '-map', '0:a:0', '-map', '1:v:0', '-disposition:v:0', 'attached_pic') }
        args.push('-c', 'copy')
        for (const [key, value] of [['title', identity.title], ['artist', identity.artist], ['album', identity.album], ['lyrics', tags.unsynchronisedLyrics?.text]]) if (value) args.push('-metadata', `${key}=${value}`, '-metadata:s:a:0', `${key}=${value}`)
        if (imageBuffer && /\.(opus|ogg)$/i.test(file)) {
          const type = Buffer.from('image/jpeg'), description = Buffer.from('Cover')
          const head = Buffer.alloc(4 + 4 + type.length + 4 + description.length + 20)
          let pos = 0
          for (const [number, data] of [[3, type], [description.length, description]]) { head.writeUInt32BE(number, pos); pos += 4; if (number === 3) { head.writeUInt32BE(type.length, pos); pos += 4 } data.copy(head, pos); pos += data.length }
          for (const number of [0, 0, 0, 0, imageBuffer.length]) { head.writeUInt32BE(number, pos); pos += 4 }
          // ffmetadata avoids the OS limit on a single command-line argument.
          const metadataFile = join(folder, '.cover-metadata.txt')
          await writeFile(metadataFile, `;FFMETADATA1\nmetadata_block_picture=${Buffer.concat([head, imageBuffer]).toString('base64')}\n`, { mode: 0o600 })
          args.splice(args.indexOf('-c'), 0, '-f', 'ffmetadata', '-i', metadataFile, '-map_metadata', '1')
        }
        args.push(output)
        await ffmpeg('ffmpeg', args, { timeout: 30000, maxBuffer: 1024 * 1024 })
        await rename(output, file)
      } finally { await unlink(output).catch(() => {}); await unlink(coverFile).catch(() => {}); await unlink(join(folder, '.cover-metadata.txt')).catch(() => {}) }
    } else {
      return { cover: false, lyrics: false }
    }
  } catch { await unlink(temp).catch(() => {}); return { cover: false, lyrics: false } }
  return { cover, lyrics }
}
