import { writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DIRS } from './config.js'
import { sendText } from './messaging.js'
import { queueMedia } from './outbox.js'
import { log } from './log.js'

// Turns an agent result into actual WhatsApp messages.

async function materialise(url) {
  if (url.startsWith('data:')) {
    const match = /^data:([^;,]+);base64,(.+)$/.exec(url)
    if (!match) throw new Error('malformed data url')
    const ext = (match[1].split('/')[1] || 'png').split('+')[0]
    const path = join(DIRS.downloads, `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`)
    await writeFile(path, Buffer.from(match[2], 'base64'))
    return { path, name: basename(path) }
  }
  const path = url.replace(/^file:\/\//, '')
  return { path, name: path.split('/').pop() || `image-${Date.now()}.png` }
}

export async function deliver(jid, out, quoted) {
  if (!out.text && out.images.length === 0 && out.files.length === 0) {
    await sendText(jid, 'Done.', quoted)
    return
  }

  await sendText(jid, out.text, quoted)

  const items = []
  for (const url of out.images) {
    try {
      items.push(await materialise(url))
    } catch (err) {
      log('image prepare failed:', err.message)
      await sendText(jid, `(Could not prepare an image: ${err.message})`, quoted)
    }
  }
  for (const file of out.files) items.push({ path: file.path, name: file.name })

  const sent = new Set()
  for (const item of items) {
    if (sent.has(item.path)) continue
    sent.add(item.path)
    await queueMedia(jid, item.path, item.name)
  }
}
