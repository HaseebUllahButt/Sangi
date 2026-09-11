import { join } from 'node:path'
import { DIRS, TIMING } from './config.js'
import { digitsOf, isGroup, normalize } from './jid.js'
import * as contacts from './contacts.js'
import { log } from './log.js'

// Short-lived memory of images, so "make the same one but blue" can find the
// picture it refers to.

const pendingImageRequests = []
const recentReferences = new Map()
const recentGroupSenders = new Map()

export function rememberGroupSender(jid, senderPn, participant) {
  if (!isGroup(jid)) return
  const candidate = senderPn || contacts.pnFor(participant)
  if (digitsOf(candidate)) recentGroupSenders.set(jid, { pn: candidate, at: Date.now() })
}

function inferredGroupSender(jid) {
  const observed = recentGroupSenders.get(jid)
  if (!observed || Date.now() - observed.at > 15_000) return ''
  return observed.pn
}

function looksLikeImageRequest(text) {
  return /\b(generate|create|make|image|images|picture|pictures|pic|photo|portrait|art|feet|reference|ref)\b/i.test(String(text || ''))
}

function dropExpired() {
  const now = Date.now()
  for (let i = pendingImageRequests.length - 1; i >= 0; i--) {
    if (now - pendingImageRequests[i].at > TIMING.pendingImageTtlMs) pendingImageRequests.splice(i, 1)
  }
}

export function rememberPendingImageRequest(jid, senderPn, text) {
  if (!isGroup(jid) || !looksLikeImageRequest(text)) return
  dropExpired()
  const pn = digitsOf(senderPn || inferredGroupSender(jid))
  const existing = pendingImageRequests.findIndex((item) => item.jid === jid && (!pn || item.pn === pn))
  if (existing >= 0) pendingImageRequests.splice(existing, 1)
  pendingImageRequests.push({ jid, pn, text: String(text).trim(), at: Date.now() })
  while (pendingImageRequests.length > 20) pendingImageRequests.shift()
  log('pending image request:', jid, pn || '(sender unresolved)')
}

export function consumePendingImageRequest(senderPn) {
  dropExpired()
  if (pendingImageRequests.length === 0) return null
  const pn = digitsOf(senderPn)
  let index = pn ? pendingImageRequests.map((item) => item.pn).lastIndexOf(pn) : -1
  if (index < 0 && pendingImageRequests.length === 1) index = 0
  if (index < 0) return null
  return pendingImageRequests.splice(index, 1)[0]
}

export function discardPendingImageRequest(senderPn) {
  const pn = digitsOf(senderPn)
  if (!pn) return
  for (let i = pendingImageRequests.length - 1; i >= 0; i--) {
    if (pendingImageRequests[i].pn === pn) pendingImageRequests.splice(i, 1)
  }
}

export function hasPendingImageForGroup(m) {
  const jid = m.key.remoteJid
  if (!isGroup(jid) || !m.message?.imageMessage) return false
  const sender = digitsOf(m.key.senderPn || contacts.pnFor(m.key.participant) || inferredGroupSender(jid))
  const matches = pendingImageRequests.filter((item) => item.jid === jid)
  if (matches.length === 0) return false
  if (sender) return matches.some((item) => item.pn === sender)
  return matches.length === 1
}

function referenceKey(jid, senderPn, participant) {
  const candidate = senderPn || contacts.pnFor(participant) || (isGroup(jid) ? inferredGroupSender(jid) : '')
  return digitsOf(candidate) || `jid:${normalize(jid)}`
}

export function remember(m, senderPn, file, replyJid) {
  if (!file) return
  recentReferences.set(referenceKey(m.key.remoteJid, senderPn, m.key.participant), {
    path: file,
    replyJid,
    at: Date.now(),
  })
}

export function rememberGenerated(jid, senderPn, participant, replyJid, files) {
  const workspaceRoot = `${join(DIRS.workspace)}/`
  const generated = (files || []).filter((file) => {
    const path = String(file?.path || '')
    return path.startsWith(workspaceRoot) && /\.(?:jpe?g|png|webp|bmp)$/i.test(path)
  })
  const file = generated.at(-1)?.path
  if (!file) return
  recentReferences.set(referenceKey(jid, senderPn, participant), { path: file, replyJid, at: Date.now() })
  log('remembered generated image as follow-up reference:', file)
}

export function recent(m, senderPn) {
  const key = referenceKey(m.key.remoteJid, senderPn, m.key.participant)
  const reference = recentReferences.get(key)
  if (!reference || Date.now() - reference.at > TIMING.referenceTtlMs) {
    recentReferences.delete(key)
    return null
  }
  return reference
}

// Every image that arrives is remembered, so recall has to be the strict side.
// This used to fire on any generation verb, which meant an unrelated picture
// sent minutes earlier got silently attached to a brand-new request. Require
// the user to actually point at an earlier image.
const FOLLOWUP_PATTERNS = [
  /\breferences?\b/i,
  /\bref\b/i,
  /\bsame\s+(?:one|image|pic|picture|photo|subject|person|face|character|guy|girl|woman|man|lady|dude)\b/i,
  /\b(?:this|that|the|above|previous|last|earlier)\s+(?:image|pic|picture|photo)\b/i,
  /\b(?:edit|change|adjust|remix|modify|redo|regenerate|make|turn|convert)\s+(?:it|this|that|him|her|them)\b/i,
  /\b(?:use|keep|preserve|match)\s+(?:it|this|that)\b/i,
  /\bsend\s+(?:it|that)\s+again\b/i,
]

export function looksLikeFollowup(text) {
  const value = String(text || '').trim()
  if (/^(where|did|has|is there|any).{0,24}(image|pic|photo|output)/i.test(value)) return false
  return FOLLOWUP_PATTERNS.some((pattern) => pattern.test(value))
}
