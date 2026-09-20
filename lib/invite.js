import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson, writeJson } from './store.js'
import { digitsOf } from './jid.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const INVITE_FILE = join(ROOT, 'creds', 'invites.json')
const VERIFIED_FILE = join(ROOT, 'creds', 'verified.json')

let invites = null
let verified = null

export async function load() {
  const data = await readJson(INVITE_FILE, { codes: {} })
  invites = data.codes && typeof data.codes === 'object' ? data.codes : {}
  // ensure at least one demo code exists
  if (!Object.keys(invites).length) {
    invites['WELCOME-2026'] = { uses: 0, maxUses: 50, createdAt: Date.now() }
    await writeJson(INVITE_FILE, { codes: invites })
  }
  const vData = await readJson(VERIFIED_FILE, { numbers: [] })
  verified = new Set((vData.numbers || []).map(digitsOf).filter(Boolean))
}

async function saveInvites() {
  await writeJson(INVITE_FILE, { codes: invites })
}

async function saveVerified() {
  await writeJson(VERIFIED_FILE, { numbers: [...verified] })
}

export function isVerified(number) {
  const d = digitsOf(number)
  return d && verified && verified.has(d)
}

export async function verifyCode(number, code) {
  if (!invites) await load()
  const clean = String(code || '').trim().toUpperCase().replace(/\s+/g, '')
  if (!clean) return { ok: false, reason: 'no code' }
  const entry = invites[clean]
  if (!entry) return { ok: false, reason: 'invalid code' }
  if (entry.maxUses && entry.uses >= entry.maxUses) return { ok: false, reason: 'code expired' }
  const d = digitsOf(number)
  if (!d) return { ok: false, reason: 'invalid number' }
  if (verified.has(d)) return { ok: true, already: true }
  entry.uses += 1
  verified.add(d)
  await Promise.all([saveInvites(), saveVerified()])
  return { ok: true }
}

export async function createCode(code, maxUses = 10) {
  if (!invites) await load()
  const clean = String(code).trim().toUpperCase().replace(/\s+/g, '')
  invites[clean] = { uses: 0, maxUses, createdAt: Date.now() }
  await saveInvites()
  return clean
}

export async function listCodes() {
  if (!invites) await load()
  return invites
}

export function onboardingText() {
  return `*Welcome!* I am Sangi, your assistant on WhatsApp.

You are not verified yet, so you can only chat with me here.

To get full access, send an invite code. Ask the owner for a code, it looks like *WELCOME-2026*.

Just reply with the code, like:
WELCOME-2026

Once verified, you get your own private session and full features.`
}
