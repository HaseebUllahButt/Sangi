import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
import { HELM } from './config.js'

// The link to Helm. Sangi does not run a model itself: it talks to Helm
// chats through Helm's own client code, the same
// code the `helm` command uses. Helm runs the agent, its tools and its
// approvals; this file sends a message and reads back the answer.

let lib = null

// Where Helm is installed: HELM_ROOT, or read from the `helm` launcher.
export function helmRoot() {
  if (process.env.HELM_ROOT) return process.env.HELM_ROOT
  for (const shim of [join(homedir(), '.helm', 'bin', 'helm')]) {
    if (!existsSync(shim)) continue
    const m = readFileSync(shim, 'utf8').match(/"([^"]+\/packages\/connect\/bin\/helm\.js)"/)
    if (m) return dirname(dirname(dirname(dirname(m[1]))))
  }
  throw new Error('Helm is not installed here (no ~/.helm/bin/helm). Set HELM_ROOT.')
}

async function load() {
  if (lib) return lib
  const root = helmRoot()
  const url = (path) => pathToFileURL(join(root, path)).href
  const [protocol, network, hub, input, brain] = await Promise.all([
    import(url('packages/protocol/index.js')),
    import(url('packages/protocol/network.js')),
    import(url('packages/connect/src/hub-client.js')),
    import(url('packages/protocol/reliable-input.js')),
    import(url('packages/connect/src/brain.js')),
  ])
  lib = { M: protocol.M, requireNetwork: network.requireNetwork, hubRpc: hub.hubRpc, reliableInput: input.reliableInput, fold: brain.fold }
  return lib
}

// The machine that holds the brain chat: HELM_MACHINE (a name), else this one.
async function target() {
  const { requireNetwork } = await load()
  const net = requireNetwork()
  const want = String(process.env.HELM_MACHINE || '').toLowerCase()
  if (!want) return { net, env: net.self, name: net.machines?.[net.self]?.name || 'this machine' }
  const hit = Object.values(net.machines || {}).find((m) => m.name.toLowerCase() === want || m.id === want)
  if (!hit) throw new Error(`no Helm machine called "${process.env.HELM_MACHINE}"`)
  return { net, env: hit.id, name: hit.name }
}

// A short hiccup on the way to Helm (the local hub busy for a moment) must not
// fail the owner's message. Calls that never reached Helm's answer are tried
// again; starting a chat is not, because that could start two.
const NO_RETRY = new Set(['session.start'])

export async function rpc(method, params = {}, timeout = 25_000, { tries = 4 } = {}) {
  const { hubRpc } = await load()
  const { net, env } = await target()
  for (let n = 1; ; n++) {
    try {
      return await hubRpc(net, env, method, params, { timeout, budget: timeout })
    } catch (err) {
      if (err.rpc || n >= tries || NO_RETRY.has(method)) throw err
      await new Promise((resolve) => setTimeout(resolve, 1000 * n))
    }
  }
}

export async function methods() {
  return (await load()).M
}

export async function accounts() {
  const M = await methods()
  return (await rpc(M.AGENT_LIST, { models: false })).agents || []
}

export async function startChat({ cwd, account, model, effort, mode, title }) {
  const M = await methods()
  const list = await accounts()
  const agent = list.find((a) => a.id === account)
  if (!agent) throw new Error(`no Helm account "${account}"; accounts here: ${list.map((a) => a.id).join(', ')}`)
  if (!agent.available) throw new Error(`Helm account "${account}" is not signed in`)
  const { session } = await rpc(M.SESSION_START, { cwd, profileId: agent.id, model: model || undefined, effort: effort || undefined, mode: mode || undefined, title }, 60_000)
  return session
}

export async function session(id) {
  const M = await methods()
  const res = await rpc(M.SESSION_EVENTS, { id, tail: 1, limit: 1 })
  return { session: res.session, last: res.last ?? 0, pending: res.pending || [] }
}

// Helpers that a chat started, here or on another machine. Helm does not report
// their results to a hidden chat, and every task chat here is hidden.
const ACTIVE = ['starting', 'working', 'blocked']
export async function helpers(id) {
  const M = await methods()
  const [{ session: chat }, { sessions = [] }] = await Promise.all([session(id), rpc(M.SESSION_LIST, { parentId: id })])
  const local = sessions.filter(s => s.delegation?.parentId === id).map(({ delegation: d, ...s }) => ({
    id: s.id, title: s.title, startedAt: s.createdAt, finishedAt: d.finishedAt, toldFor: d.toldFor,
    status: ACTIVE.includes(s.status) ? s.status : ACTIVE.includes(d.status) ? 'working' : d.status || 'done',
  }))
  const remote = (chat?.remoteHelpers || []).filter(h => !h.removed && !h.archived)
  return [...local, ...remote].map(h => ({ ...h, active: ACTIVE.includes(h.status) }))
}

export async function events(id, since) {
  const M = await methods()
  return rpc(M.SESSION_EVENTS, { id, since, limit: 1000 })
}

// Sends one message. Returns the message id used to find its turn.
export const newMessageId = () => randomBytes(16).toString('hex') // Helm wants 32 hex characters

export async function send(id, text, attachments = [], delivery = 'auto', messageId = newMessageId()) {
  const { reliableInput } = await load()
  await reliableInput((method, params, timeout) => rpc(method, params, timeout), { id, data: text, attachments, delivery }, { messageId })
  return messageId
}

export async function archive(id, archived = true) {
  const M = await methods()
  return rpc(M.SESSION_ARCHIVE, { id, archived })
}

export async function interrupt(id) {
  const M = await methods()
  return rpc(M.SESSION_INTERRUPT, { id })
}

export async function answer(id, requestId, option) {
  const M = await methods()
  return rpc(M.SESSION_ANSWER, { id, requestId, decision: { option } })
}

// The answer of one turn: only the text after the last tool step. Text the
// agent wrote before a tool ("checking now") is not part of the answer.
export function answerOf(turn) {
  const items = (turn?.items || []).filter((i) => !i.parentId)
  let lastTool = -1
  items.forEach((i, n) => { if (i.kind !== 'text' && i.kind !== 'thinking') lastTool = n })
  return items.slice(lastTool + 1).filter((i) => i.kind === 'text').map((i) => i.text.trim()).filter(Boolean).join('\n\n')
}

// The newest finished line the agent wrote before it went on with the work.
function noteOf(events) {
  let id, text = '', note = ''
  for (const e of events) {
    if (e.type === 'item.start' && !e.parentId) {
      if (e.kind === 'text') { id = e.id; text = '' }
      else if (e.kind !== 'thinking' && text.trim()) note = text.trim()
    } else if (e.type === 'item.delta' && e.id === id) text += e.text || ''
  }
  return note
}

// Did the agent get this message? Asked after a restart of the bot.
export async function received(id, messageId, since) {
  let cursor = since
  let refused = false
  for (let page = 0; page < 50; page++) {
    const res = await events(id, cursor)
    const list = (res.events || []).filter(e => e.seq > cursor)
    const start = list.find(e => e.type === 'turn.start' && e.messageId === messageId)
    if (start) {
      refused = (res.events || []).some(e => e.type === 'turn.done' && e.turnId === start.turnId && e.startRefused)
      return !refused
    }
    if (!res.hasMore || !list.length) return false
    cursor = list.at(-1).seq
  }
  return false
}

// Follows the answer to one message. Helm writes our message as a turn with
// our messageId, then the agent's work arrives as its own turn right after.
// Call poll() again and again; it reads only new events each time.
export function watchTurn(id, messageId, since) {
  const seen = []
  let cursor = since, idleSince, nudged = false, missing = false, cutSince
  return {
    async poll(isCurrent = () => true) {
      const { fold } = await load()
      let res, progress = false
      for (let page = 0; page < 20; page++) {
        res = await events(id, cursor)
        const list = (res.events || []).filter((e) => e.seq > cursor)
        if (list.some(e => e.type.startsWith('item.') || e.type === 'turn.start')) progress = true
        seen.push(...list)
        if (list.length) cursor = list.at(-1).seq
        if (!res.hasMore || !list.length) break
      }
      const pending = res?.pending || []
      const sessionInfo = res?.session
      const start = seen.find((e) => e.type === 'turn.start' && e.messageId === messageId)
      if (!start) return { state: 'waiting', text: '', pending, session: sessionInfo }
      const after = seen.filter((e) => e.seq >= start.seq)
      if (after.some((e) => e.type === 'turn.remove' && e.turnId === start.turnId)) return { state: 'stopped', text: '', pending, session: sessionInfo }
      // A correction can join a running answer (turn.accept) or get a new
      // answer (inputId). A local echo of the next message is never an answer.
      const linked = after.find(e => e.type === 'turn.start' && e.inputId === start.turnId)
      const accepted = after.find(e => ['turn.accept', 'turn.receipt'].includes(e.type) && e.turnId === start.turnId)
      const running = accepted && seen.findLast(e => e.type === 'turn.start' && !e.messageId &&
        e.seq < accepted.seq && !seen.some(d => d.type === 'turn.done' && d.turnId === e.turnId && d.seq < accepted.seq))
      const legacy = after.find(e => e.type === 'turn.start' && !e.messageId && !e.inputId)
      const answer = linked || running || legacy
      const answerId = (answer || start).turnId
      let done = seen.findLast(e => e.type === 'turn.done' && e.turnId === answerId)
      // Helm can report a turn as cut off by mistake and then show it again.
      // The turn is over only when it stays quiet. An owner's Stop has no error.
      if (done?.status === 'interrupted' && done.error) {
        const back = seen.some(e => e.seq > done.seq && e.type === 'turn.start' && e.turnId === answerId)
        const quiet = sessionInfo?.status === 'idle' && !pending.length && !res.hasMore && !progress
        cutSince = quiet ? cutSince ?? Date.now() : undefined
        const over = cutSince != null && Date.now() - cutSince >= HELM.cutGraceMs
        if (!over) return { state: 'working', note: '', progress, pending, session: sessionInfo }
        if (!back) return { state: 'failed', cut: true, text: '', error: done.error, pending, session: sessionInfo }
        done = { ...seen.at(-1), status: 'ok' }
      }
      // A successful local echo only closes the input. The model may still be working.
      if (!done || (!answer && done.status === 'ok')) {
        const idle = sessionInfo?.status === 'idle' && !pending.length &&
          !sessionInfo.queuePaused && !sessionInfo.stoppedAt && !res.hasMore
        const queued = start.queued && !answer && !accepted && !done
        idleSince = idle && queued ? idleSince ?? Date.now() : undefined
        // A steer can miss the end of the previous reply. Ask Helm to release
        // that exact queue entry once. Never resubmit the message or its files.
        const idleMs = idleSince == null ? 0 : Date.now() - idleSince
        if (!nudged && idleMs >= 5000 && isCurrent()) {
          nudged = true
          const result = await rpc((await methods()).SESSION_SEND_NOW, { id, turnId: start.turnId }, 25_000, { tries: 1 })
          missing = result.found === false
        } else if (missing && idleMs >= 15000) {
          // An absent ticket may already be in transit. Allow time for its
          // reply to appear before reporting the uncertain delivery.
          return { state: 'failed', error: 'Helm could not confirm delivery of the follow-up. I did not send it twice.' }
        }
        const from = answer ? seen.findIndex(e => e.type === 'turn.start' && e.turnId === answerId) : -1
        return { state: 'working', note: from < 0 ? '' : noteOf(seen.slice(from)), progress, pending, session: sessionInfo }
      }
      const first = seen.findIndex(e => e.type === 'turn.start' && e.turnId === answerId)
      const work = seen.filter((e, n) => n >= first && e.seq <= done.seq)
      const { turns } = fold(work.filter(e => e.type !== 'turn.start' || !e.messageId || e.turnId === answerId))
      // A turn that came back is listed twice. The answer can be in either part.
      const parts = turns.filter(t => t.turnId === answerId)
      const turn = { items: [...new Set(parts.flatMap(t => t.items || []))] }
      const state = done.status === 'ok' ? 'done' : done.status === 'interrupted' ? 'stopped' : 'failed'
      // Helm marks a turn that never started. Only then is the message safe to repeat.
      return { state, text: answerOf(turn), error: done.error || null, refused: Boolean(done.startRefused), pending, session: sessionInfo }
    },
  }
}

