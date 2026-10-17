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
export async function writeJson(path, data) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n')
  await rename(tmp, path)
}
