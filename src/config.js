import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digitsOf } from './jid.js'

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

export const DIRS = {
  // Overridable so tests can run against a scratch directory instead of the
  // live auth/state folder.
  creds: process.env.CREDS_DIR || join(ROOT, 'creds'),
  downloads: join(ROOT, 'downloads'),
  workspace: process.env.WORKSPACE_DIR || join(ROOT, 'workspace'),
  outbox: join(ROOT, 'outbox'),
  logs: join(ROOT, 'logs'),
  taskQueue: join(ROOT, 'task-queue'),
}

export const FILES = {
  lidMap: join(DIRS.creds, 'lid-map.json'),
  groups: join(DIRS.creds, 'groups.json'),
  legacyGroups: join(DIRS.creds, 'allowed-groups.json'),
  behavior: join(DIRS.creds, 'behavior.json'),
  incomingLog: join(DIRS.logs, 'incoming.jsonl'),
  lastMessage: join(DIRS.logs, 'last-message.json'),
  qrPng: join(ROOT, 'qr.png'),
  publicQrPng: '/tmp/qr/qr.png',
  publicQrRaw: '/tmp/qr/raw.txt',
}

// Owners: trusted allowlist — DM access and automatic verification.
export const OWNER_NUMBERS = String(process.env.ALLOWED_NUMBERS || '')
  .split(',')
  .map(digitsOf)
  .filter(Boolean)

// Admins: the ONLY users with control powers (commands, group activation,
// behavior changes, user management). Defaults to the first allowlist entry.
// There is no path to become an admin at runtime — it is config only.
const adminFromEnv = String(process.env.ADMIN_NUMBER || process.env.ADMIN_NUMBERS || '')
  .split(',')
  .map(digitsOf)
  .filter(Boolean)
export const ADMIN_NUMBERS = adminFromEnv.length ? adminFromEnv : OWNER_NUMBERS.slice(0, 1)

export const BRAIN_URL = process.env.OPENCODE_URL || 'http://127.0.0.1:4096'
export const RESTART_EXIT_CODE = 75
export const PAIR_PHONE_NUMBER = digitsOf(process.env.PAIR_PHONE_NUMBER)

export const LIMITS = {
  maxText: 3900,
  // WhatsApp documents go up to 2GB; 512MB keeps sends in RAM safely
  // (the whole file is buffered for upload) while covering lecture zips.
  maxFile: 512 * 1024 * 1024,
  maxImage: 16 * 1024 * 1024,
  maxDocxChars: 12000,
}

function intFromEnv(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

// Guests are anyone who is not an owner, talking in an activated group.
export const RATE = {
  guest: [
    { windowMs: 60_000, limit: intFromEnv('GUEST_MSGS_PER_MIN', 4) },
    { windowMs: 3_600_000, limit: intFromEnv('GUEST_MSGS_PER_HOUR', 30) },
  ],
  group: [
    { windowMs: 60_000, limit: intFromEnv('GROUP_MSGS_PER_MIN', 12) },
    { windowMs: 3_600_000, limit: intFromEnv('GROUP_MSGS_PER_HOUR', 90) },
  ],
}

export const TIMING = {
  reconnectBaseMs: 1000,
  reconnectMaxMs: 60_000,
  outboxRetryMs: 60_000,
  outboxMaxAgeMs: 6 * 60 * 60 * 1000,
}
