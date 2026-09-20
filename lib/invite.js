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
    invites['ITSNOTSARAH'] = { uses: 0, maxUses: 100, createdAt: Date.now() }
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

export async function unverify(number) {
  if (!verified) await load()
  const d = digitsOf(number)
  if (!d) return false
  if (!verified.has(d)) return false
  verified.delete(d)
  await saveVerified()
  return true
}

export async function removeVerified(number) {
  return unverify(number)
}

export function listVerified() {
  return verified ? [...verified] : []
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

export function onboardingText(name = 'Sangi') {
  const bot = name || 'Sangi'
  return `*Hi! I'm ${bot}* on WhatsApp.

Send your invite code to get verified.`
}
