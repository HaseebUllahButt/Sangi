import { OWNER, fakeSocket, fakeHelmInstall, fakeBrain, textMsg, until, wait } from './helpers.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'

fakeHelmInstall()
let work = () => ({ items: [['text', 'done']] })
const log = fakeBrain((text, p) => text.startsWith('[Sangi dispatcher]')
  ? { items: [['text', '{"jobs":[{"ids":[1],"title":"Report"}]}']] } : work(text, p))
const { HELM } = await import('../src/config.js')
HELM.pollMs = 15
const { setSocket } = await import('../src/wa/context.js')
const store = await import('../src/state.js')
const journal = await import('../src/journal.js')
const jobs = await import('../src/jobs.js')
const replies = await import('../src/replies.js')
const routines = await import('../src/routines.js')
const { parse } = await import('../src/wa/incoming.js')
const sock = fakeSocket()
setSocket(sock)
await store.load()
const texts = () => sock.sent.map(m => m.text).filter(Boolean)
const orders = () => log.calls.filter(c => c.method === 'session.deliver' && !c.p.data.startsWith('[Sangi dispatcher]'))

// A second copy of chat.js and jobs.js is the bot after its restart: the same
// saved state, but nothing in memory.
const restarted = () => import('../src/chat.js?again')

test('an answer that an agent finishes during a restart still reaches the owner, once', async () => {
  let finish
  work = () => ({ items: [['text', 'The report is ready']], hang: r => { finish = r } })
  const chat = await import('../src/chat.js')
  await chat.onMessages({ type: 'notify', messages: [textMsg({ from: OWNER, text: 'make the report', id: 'order' })] })
  await until(() => finish && !Object.keys(store.state.ownerInbox).length)
  const saved = structuredClone(store.state.tasks[0])
  assert.ok(saved.open.message)
  // The old process ends: it can no longer send. The agent goes on in Helm.
  jobs.stop()
  await wait(80)
  await store.save()
  await store.load()
  store.state.tasks = [saved]
  const base = globalThis.fakeHelm
  const at = Date.now()
  let release = false
  globalThis.fakeHelm = async (method, p) => {
    const res = await base(method, p)
    if (method !== 'session.events' || p.id !== saved.sessionId || p.tail) return res
    // stop() above interrupted the fake turn; show it as running, then done.
    const events = res.events.filter(e => e.type !== 'turn.done')
    if (!release) return { ...res, events, session: { ...res.session, status: 'working' } }
    const turnId = events.findLast(e => e.type === 'turn.start')?.turnId ?? log.events.findLast(e => e.type === 'turn.start' && e.session === saved.sessionId).turnId
    return { ...res, events: [...events,
      { seq: 9001, type: 'item.start', turnId, id: 'late', kind: 'text' }, { seq: 9002, type: 'item.delta', turnId, id: 'late', text: 'The report is ready' },
      { seq: 9003, type: 'turn.done', turnId, status: 'ok' }].filter(e => e.seq > (p.since || 0)) }
  }
  const before = orders().length
  const again = await restarted()
  const following = again.resumeTasks(at)
  await wait(60)
  assert.ok(!texts().includes('The report is ready'))
  release = true
  await following
  globalThis.fakeHelm = base
  assert.equal(texts().filter(t => t === 'The report is ready').length, 1)
  assert.equal(orders().length, before, 'the order is not sent to the agent again')
  assert.equal(store.state.tasks[0].open, null)
})

test('an order that no agent had yet runs after the restart, and only once', async () => {
  work = () => ({ items: [['text', 'Weather is fine']] })
  const msg = parse(textMsg({ from: OWNER, text: 'weather?', id: 'w1' }))
  assert.equal(await journal.claim(msg), true)
  await journal.hold(msg)
  await store.load()
  assert.equal(await journal.claim(msg), false, 'WhatsApp may deliver it again')
  const chat = await import('../src/chat.js')
  await chat.recoverOwnerInbox()
  await until(() => texts().includes('Weather is fine'))
  await until(() => !Object.keys(store.state.ownerInbox).length)
  await chat.recoverOwnerInbox()
  await wait(80)
  assert.equal(texts().filter(t => t === 'Weather is fine').length, 1)
})

test('an answer waits while WhatsApp is away', async () => {
  setSocket(null)
  await replies.reply('Your file is ready')
  await store.load()
  assert.equal(store.state.unsent.length, 1)
  await replies.flushReplies()
  assert.equal(store.state.unsent.length, 1)
  setSocket(sock)
  await Promise.all([replies.flushReplies(), replies.flushReplies()])
  assert.equal(texts().filter(t => t === 'Your file is ready').length, 1)
  assert.equal(store.state.unsent.length, 0)
})

test('a reminder does not wait for a long task, and a cut-off task knows it', async () => {
  const item = (id, kind, extra) => ({ id, kind, to: 'x', chat: 'x', active: true, next: Date.now() - 1, createdAt: Date.now(), ...extra })
  store.state.routines = [item('t', 'task', { startedAt: 1 }), item('r', 'reminder')]
  const ran = []
  let release
  const execute = async r => {
    ran.push([r.id, Boolean(r.interrupted)])
    if (r.id === 't') await new Promise(resolve => { release = resolve })
  }
  const first = routines._test.tick(execute)
  await until(() => ran.length === 2 && store.state.routines.find(r => r.id === 'r').done)
  await routines._test.tick(execute)
  assert.deepEqual(ran.sort(), [['r', false], ['t', true]])
  release()
  await first
  const task = store.state.routines.find(r => r.id === 't')
  assert.equal(task.done, true)
  assert.equal(task.startedAt, undefined)
})

test('a damaged state file does not lose the reminders', async () => {
  const { FILES } = await import('../src/config.js')
  store.state.routines = [{ id: 'keep', kind: 'reminder', text: 'project due' }]
  await store.save()
  await store.load()
  await writeFile(FILES.state, '{"version":2,"rout')
  await store.load()
  assert.equal(store.state.routines[0].text, 'project due')
})
