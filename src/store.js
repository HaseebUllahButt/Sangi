import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'

export async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return fallback
  }
}

// Write to a temp file and rename. A crash halfway through a plain writeFile
// leaves truncated JSON behind, which then fails to parse on the next boot and
// silently resets whatever state it held (the group list, the LID map).
const writes = new Map()
export function writeJson(path, data) {
  const body = JSON.stringify(data, null, 2) + '\n'
  // Concurrent chat and worker writes must not share a temp file mid-rename.
  const next = (writes.get(path) || Promise.resolve()).catch(() => {}).then(async () => {
    await mkdir(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}`
    await writeFile(tmp, body, { mode: 0o600 })
    await rename(tmp, path)
  })
  writes.set(path, next)
  next.finally(() => { if (writes.get(path) === next) writes.delete(path) }).catch(() => {})
  return next
}
