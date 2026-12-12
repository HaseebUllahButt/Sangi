import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'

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

export async function events(id, since) {
  const M = await methods()
  return rpc(M.SESSION_EVENTS, { id, since, limit: 1000 })
}

// Sends one message. Returns the message id used to find its turn.
export async function send(id, text, attachments = [], delivery = 'auto') {
  const { reliableInput } = await load()
  const messageId = randomBytes(16).toString('hex') // Helm wants 32 hex characters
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

// Follows the answer to one message. Helm writes our message as a turn with
// our messageId, then the agent's work arrives as its own turn right after.
// Call poll() again and again; it reads only new events each time.
export function watchTurn(id, messageId, since) {
  const seen = []
  let cursor = since
  return {
    async poll() {
      const { fold } = await load()
      let res
      for (let page = 0; page < 20; page++) {
        res = await events(id, cursor)
        const list = (res.events || []).filter((e) => e.seq > cursor)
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
      const accepted = after.find(e => e.type === 'turn.accept' && e.turnId === start.turnId)
      const running = accepted && seen.findLast(e => e.type === 'turn.start' && !e.messageId &&
        e.seq < accepted.seq && !seen.some(d => d.type === 'turn.done' && d.turnId === e.turnId && d.seq < accepted.seq))
      const legacy = after.find(e => e.type === 'turn.start' && !e.messageId && !e.inputId)
      const answerId = (linked || running || legacy || start).turnId
      const done = seen.find(e => e.type === 'turn.done' && e.turnId === answerId)
      if (!done) return { state: 'working', pending, session: sessionInfo }
      const first = seen.findIndex(e => e.type === 'turn.start' && e.turnId === answerId)
      const work = seen.slice(first, seen.indexOf(done) + 1)
      const { turns } = fold(work.filter(e => e.type !== 'turn.start' || !e.messageId || e.turnId === answerId))
      const turn = turns.find(t => t.turnId === answerId)
      const state = done.status === 'ok' ? 'done' : done.status === 'interrupted' ? 'stopped' : 'failed'
      return { state, text: answerOf(turn), error: done.error || null, pending, session: sessionInfo }
    },
  }
}

