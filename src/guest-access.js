import { readFile, writeFile, mkdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { CHAT_GUESTS, DIRS } from './config.js'

export const ACCESS_FILE = join(DIRS.data, 'guest-access.json')

export async function guestNumbers() {
  try {
    const data = JSON.parse(await readFile(ACCESS_FILE, 'utf8'))
    return Array.isArray(data.numbers) ? data.numbers.filter((n) => /^\d{10,15}$/.test(n)) : []
  } catch (err) {
    if (err.code === 'ENOENT') return CHAT_GUESTS
    return []
  }
}

export async function setGuestAccess(number, enabled) {
  const n = String(number || '').replace(/\D/g, '')
  if (!/^\d{10,15}$/.test(n)) throw new Error('Use a full international number.')
  const numbers = await guestNumbers()
  const next = enabled ? [...new Set([...numbers, n])] : numbers.filter((x) => x !== n)
  await mkdir(DIRS.data, { recursive: true })
  const temp = `${ACCESS_FILE}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temp, JSON.stringify({ numbers: next }, null, 2) + '\n', { mode: 0o600 })
  await rename(temp, ACCESS_FILE)
  return next
}

export async function isGuest(msg) {
  return !msg.isGroup && (await guestNumbers()).includes(String(msg.number || ''))
}
