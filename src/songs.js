import { appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DIRS, OWNER } from './config.js'
import { songIdentity } from './song-metadata.js'
import { log } from './log.js'

// Every song the owner gets lands in assistant/songs.md. It is the best record
// of their taste, and the list of songs that a recommendation must not repeat.
export async function delivered({ jid, source, name, mt }) {
  if (jid !== `${OWNER}@s.whatsapp.net` || !String(mt).startsWith('audio/')) return
  try {
    const base = name.replace(/\.[^.]+$/, '')
    const info = await readFile(source.replace(/\.[^.]+$/, '.info.json'), 'utf8').then(JSON.parse).catch(() => null)
    const { artist, title } = info ? songIdentity(info) : {}
    const song = artist && title ? `${artist} - ${title}` : base
    const day = new Date().toISOString().slice(0, 10)
    await appendFile(join(DIRS.assistant, 'songs.md'), `- ${day} ${song.replace(/\s+/g, ' ').trim()}\n`)
  } catch (err) {
    log('cannot add to the song list:', err.message)
  }
}
