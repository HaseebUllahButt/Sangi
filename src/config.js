import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const digits = (value) => String(value || '').replace(/[^0-9]/g, '')
const int = (name, fallback) => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

// Everything the bot writes lives under DATA_DIR, except the WhatsApp login,
// which keeps its old place so an existing pairing survives.
const DATA = process.env.DATA_DIR || join(ROOT, 'data')

export const DIRS = {
  creds: process.env.CREDS_DIR || join(ROOT, 'creds'),
  data: DATA,
  downloads: join(DATA, 'downloads'),
  outbox: join(DATA, 'outbox'),
  // The brain chat works in this folder. Its AGENTS.md is the assistant's
  // voice and rules; its MEMORY.md is what it keeps about the owner.
  assistant: process.env.ASSISTANT_DIR || join(ROOT, 'assistant'),
  addons: process.env.ADDONS_DIR || join(ROOT, 'addons'),
}

export const FILES = {
  lidMap: join(DIRS.creds, 'lid-map.json'),
  state: join(DATA, 'state.json'),
  qrPng: join(DATA, 'qr.png'),
  bridge: join(DATA, 'bridge.json'),
}

// The one person the assistant works for. Nobody else gets an answer.
export const OWNER = digits(process.env.OWNER_NUMBER || process.env.ADMIN_NUMBER || String(process.env.ALLOWED_NUMBERS || '').split(',')[0])

// Guests can talk to the assistant without gaining the owner's machine access.
const numbers = (list) => String(list || '').split(',').map(digits).filter((n) => n.length >= 10)
export const CHAT_GUESTS = numbers(process.env.CHAT_GUEST_NUMBERS)

export const TIMEZONE = process.env.TIMEZONE || 'Asia/Karachi'
export const PAIR_PHONE_NUMBER = digits(process.env.PAIR_PHONE_NUMBER)

export const HELM = {
  // A Helm account on the machine that runs the brain (see `helm agents`).
  account: process.env.HELM_ACCOUNT || 'codex',
  model: process.env.HELM_MODEL || 'gpt-6.1-terra',
  effort: process.env.HELM_EFFORT || 'high',
  // Helm permission mode for the brain chat; empty keeps the account default.
  mode: process.env.HELM_MODE || '',
  title: process.env.HELM_TITLE || 'Sangi (WhatsApp)',
  // Keep the brain chat out of the Helm sidebar (it stays under Archived). HELM_HIDE=0 shows it.
  hide: process.env.HELM_HIDE !== '0',
  turnTimeoutMs: int('TURN_TIMEOUT_MS', 30 * 60_000),
  pollMs: 300,
  helperPollMs: 5000,
  // How long a turn that Helm calls cut off must stay quiet before the bot believes it.
  cutGraceMs: 5000,
  // Reminders wait while a scheduled task runs, so do not wait long for its helpers.
  scheduledHelperMs: 20 * 60_000,
}

// YouTube to MP3 (src/youtube.js). Some servers are blocked by YouTube; set
// YTDLP_PROXY (for example socks5://127.0.0.1:40000) to go through a proxy.
// YTDLP_GEO_PROXY is tried when a video is blocked in the server's country
// (for example Tor: socks5://127.0.0.1:9050).
export const YTDLP = {
  bin: process.env.YTDLP_BIN || 'yt-dlp',
  proxy: process.env.YTDLP_PROXY || '',
  geoProxy: process.env.YTDLP_GEO_PROXY || '',
  quality: process.env.YTDLP_QUALITY || '160K',
  timeoutMs: int('YTDLP_TIMEOUT_MS', 10 * 60_000),
}

// Waits before a message that the busy AI service refused goes out again.
export const REFUSED_WAITS_MS = [1000, 2000, 4000, 8000, 15_000, 30_000, 30_000]

export const LIMITS = {
  maxText: 3900,
  maxFile: 100 * 1024 * 1024,
  maxImage: 16 * 1024 * 1024,
  maxDocxChars: 12_000,
  maxAttachBytes: 18 * 1024 * 1024,
  // Messages to anyone other than the owner.
  sendBurst: int('SEND_BURST_MAX', 10),
  sendPerHour: int('SEND_PER_HOUR_MAX', 30),
  sendPerTargetHour: int('SEND_PER_TARGET_HOUR_MAX', 15),
  sendGapMs: 1500,
}

export const TIMING = {
  typingRefreshMs: 3000,
  // One progress line for a slow task. It changes in place, so it never floods the chat.
  liveAfterMs: 12_000,
  liveEveryMs: 8000,
  liveEditMs: 14 * 60_000, // WhatsApp refuses edits after 15 minutes
  burstQuietMs: 180,
  bundleQuietMs: 900,
  // The owner forwards files first and types the order a few seconds later.
  forwardQuietMs: 3500,
  burstMaxWaitMs: 3000,
  forwardMaxWaitMs: 10_000,
  approvalTtlMs: 60 * 60_000,
  routineTickMs: 15_000,
  helperPickupMs: 12 * 60 * 60_000,
  offlineMaxAgeMs: 10 * 60_000,
  // The owner's messages still count after a long outage. Their ids are saved, so none runs twice.
  ownerMaxAgeMs: 12 * 60 * 60_000,
  reconnectBaseMs: 1000,
  reconnectMaxMs: 60_000,
  outboxRetryMs: 60_000,
  outboxMaxAgeMs: 6 * 60 * 60_000,
}
