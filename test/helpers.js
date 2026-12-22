// Test setup: temporary folders, a fake WhatsApp socket and a fake engine.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'

const dir = mkdtempSync(join(tmpdir(), 'sangi-test-'))
process.env.DATA_DIR = join(dir, 'data')
process.env.CREDS_DIR = join(dir, 'creds')
process.env.OWNER_NUMBER = '923000000001'
process.env.CHAT_GUEST_NUMBERS = '923000000002'
process.env.ADDONS_DIR = join(dir, 'addons')
process.env.HELM_ACCOUNT = 'codex'
process.env.ASSISTANT_DIR = join(dir, 'assistant')
process.env.TIMEZONE = 'Asia/Karachi'

export const OWNER = '923000000001'
export const FRIEND = '923000000002'
export const STRANGER = '923000000009'

// Records every message the bot would send.
export function fakeSocket() {
  const sent = []
  return {
    sent,
    user: { id: '923000000000:5@s.whatsapp.net' },
    async sendMessage(jid, content) {
      sent.push({ jid, ...content })
      return { key: { id: `out-${sent.length}` } }
    },
    presence: [],
    read: [],
    async sendPresenceUpdate(state, jid) { this.presence.push({ state, jid }) },
    async readMessages(keys) { this.read.push(...keys) },
    async groupMetadata() { return { subject: 'Test group' } },
    async groupFetchAllParticipating() { return {} },
  }
}

export function textMsg({ from, text, group = '', id, quoted, mentions } = {}) {
  const key = group
    ? { remoteJid: group, participant: `${from}@s.whatsapp.net`, id: id || `in-${Math.random()}` }
    : { remoteJid: `${from}@s.whatsapp.net`, id: id || `in-${Math.random()}` }
  const message = quoted || mentions
    ? { extendedTextMessage: { text, contextInfo: { mentionedJid: mentions || [], ...(quoted || {}) } } }
    : { conversation: text }
  return { key, message, pushName: 'Tester', messageTimestamp: Math.floor(Date.now() / 1000) }
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms))
export async function until(check, ms = 3000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return true
    await wait(20)
  }
  throw new Error('timed out waiting')
}

// A fake Helm install. hub-client.js forwards every call to
// globalThis.fakeHelm(method, params), which the test provides.
export function fakeHelmInstall() {
  const root = join(dir, 'helm')
  const put = (path, body) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), body) }
  put('packages/protocol/index.js', `export const M = { AGENT_LIST: 'agent.list', SESSION_START: 'session.start', SESSION_LIST: 'session.list', SESSION_EVENTS: 'session.events', SESSION_SEND_NOW: 'session.send-now', SESSION_INTERRUPT: 'session.interrupt', SESSION_ANSWER: 'session.answer', SESSION_EFFORT: 'session.effort', SESSION_KILL: 'session.kill', SESSION_ARCHIVE: 'session.archive' }`)
  put('packages/protocol/network.js', `export const requireNetwork = () => ({ self: 'vm1', machines: { vm1: { id: 'vm1', name: 'VM' } } })`)
  put('packages/protocol/reliable-input.js', `export const reliableInput = (rpc, params, { messageId }) => rpc('session.deliver', { ...params, messageId }, 10000)`)
  put('packages/connect/src/hub-client.js', `export const hubRpc = (net, env, method, params) => globalThis.fakeHelm(method, params)`)
  put('packages/connect/src/brain.js', `export function fold(events) {
    const turns = []; const items = new Map()
    for (const e of events) {
      if (e.type === 'turn.start') turns.push({ turnId: e.turnId, items: [], status: null })
      if (e.type === 'item.start') { const it = { id: e.id, kind: e.kind, text: '' }; items.set(e.id, it); turns.findLast((t) => t.turnId === e.turnId)?.items.push(it) }
      if (e.type === 'item.delta') { const it = items.get(e.id); if (it) it.text += e.text }
      if (e.type === 'turn.done') { const t = turns.find((x) => x.turnId === e.turnId); if (t) t.status = e.status }
    }
    return { turns, items }
  }`)
  process.env.HELM_ROOT = root
  return root
}

// A fake brain chat: answer(text) returns { items: [[kind, text]], pending?, hang? }.
export function fakeBrain(answer) {
  const log = { events: [], sessions: [], calls: [], helpers: {} }
  let seq = 0
  const running = new Map()
  const push = (e) => { log.events.push({ seq: ++seq, ...e }); return seq }
  globalThis.fakeHelm = async (method, p) => {
    log.calls.push({ method, p })
    const open = running.get(p.id)
    if (method === 'agent.list') return { agents: [{ id: 'codex', engine: 'codex', available: true }] }
    if (method === 'session.list' && p.parentId) return { sessions: [] }
    if (method === 'session.list') return { sessions: log.sessions.map(s => ({ ...s.params, ...s })) }
    if (method === 'session.start') { const s = { id: `s${log.sessions.length + 1}`, status: 'idle' }; log.sessions.push({ ...s, params: p }); return { session: s } }
    if (method === 'session.events') {
      const events = log.events.filter((e) => e.seq > (p.since || 0) && e.session === p.id)
      return { events: p.tail ? events.slice(-p.tail) : events, last: seq, session: { id: p.id, effort: 'high', status: open ? 'working' : 'idle', remoteHelpers: log.helpers[p.id] || [] }, pending: open?.pending || [], hasMore: false }
    }
    if (method === 'session.interrupt') {
      if (open) { push({ session: p.id, type: 'turn.done', turnId: open.turnId, status: 'interrupted' }); running.delete(p.id) }
      return { ok: true }
    }
    if (method === 'session.answer') { log.answered = p; if (open) open.pending = []; open?.release?.(); return { ok: true } }
    if (method === 'session.archive') { const s = log.sessions.find((x) => x.id === p.id); if (s) s.archived = p.archived; return { session: { id: p.id, archived: p.archived } } }
    if (method === 'session.deliver') {
      const local = `local-${p.messageId}`
      push({ session: p.id, type: 'turn.start', turnId: local, messageId: p.messageId, text: p.data })
      const steering = p.delivery === 'steer' && open
      const turnId = steering ? open.turnId : `t${seq}`
      const plan = await answer(p.data, p)
      // Like Helm when the service is busy: the turn ends before it starts.
      if (plan.refuse) {
        push({ session: p.id, type: 'turn.done', turnId: local, status: 'error', error: 'Server overloaded; retry later.', startRefused: true })
        return { ok: true }
      }
      const current = { turnId, pending: [] }
      running.set(p.id, current)
      setTimeout(async () => {
        if (steering) push({ session: p.id, type: 'turn.accept', turnId: local })
        else push({ session: p.id, type: 'turn.start', turnId, inputId: local })
        // Like Helm: the question shows only once the agent waits on it.
        if (plan.pending) await new Promise((r) => { current.release = r; current.pending = plan.pending })
        if (plan.hang) await new Promise((r) => { current.release = r; plan.hang(r) })
        if (running.get(p.id) !== current) return
        plan.items.forEach(([kind, text], i) => {
          push({ session: p.id, type: 'item.start', turnId, id: `${turnId}-${i}`, kind })
          if (text) push({ session: p.id, type: 'item.delta', turnId, id: `${turnId}-${i}`, text })
        })
        push({ session: p.id, type: 'turn.done', turnId, status: plan.status || 'ok', error: plan.error })
        running.delete(p.id)
      }, 30)
      return { ok: true }
    }
    throw new Error(`fake helm: unknown method ${method}`)
  }
  return log
}
