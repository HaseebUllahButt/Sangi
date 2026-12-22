import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DIRS } from './config.js'
import { log } from './log.js'

// Personal extras for guest chats, such as a school or work account. Each
// addons/*.js file can export:
//   handle(msg)                     true when it answered the message itself
//   tools                           [name, description, properties, required][]
//   run(name, args, msg, { file })  the result of one of its tools
// Git ignores the folder, so private tools stay on this machine.

let loading
export function addons() {
  loading ||= load()
  return loading
}

async function load() {
  const names = await readdir(DIRS.addons).catch(() => [])
  const found = []
  for (const name of names.filter(n => n.endsWith('.js')).sort()) {
    try {
      found.push(await import(pathToFileURL(join(DIRS.addons, name)).href))
      log('add-on loaded:', name)
    } catch (err) {
      // One broken extra must not stop the assistant.
      log('add-on failed:', name, err.message)
    }
  }
  return found
}
