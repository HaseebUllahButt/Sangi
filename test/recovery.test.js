import { fakeBrain, fakeHelmInstall } from './helpers.js'
import test from 'node:test'
import assert from 'node:assert/strict'

fakeHelmInstall()
const { HELM } = await import('../src/config.js')
const { watchTurn } = await import('../src/helm.js')
const { run, newTask } = await import('../src/jobs.js')
HELM.pollMs = 5

test('A follow-up stays queued when the previous worker finishes without text', async t => {
  const now = t.mock.method(Date, 'now', () => 1000)
  let status = 'working'
  const log = [
    { type: 'turn.start', turnId: 'training', inputId: 'original' },
    { type: 'turn.start', turnId: 'correction', messageId: 'm', queued: true },
  ]
  const calls = []
  globalThis.fakeHelm = async (method, p) => {
    if (method === 'session.events') return {
      session: { status }, events: log.map((e, i) => ({ ...e, seq: i + 1 })).slice(p.since),
    }
    assert.equal(method, 'session.send-now')
    calls.push(p)
    return { found: true, sent: true }
  }
  const w = watchTurn('chat', 'm', 0)
  await w.poll()
  now.mock.mockImplementation(() => 20000)
  await w.poll()
  log.push({ type: 'turn.done', turnId: 'training', status: 'ok' })
  status = 'idle'
  await w.poll()
  assert.equal(calls.length, 0)
  now.mock.mockImplementation(() => 26000)
  await w.poll()
  await w.poll()
  assert.deepEqual(calls, [{ id: 'chat', turnId: 'correction' }])
  log.push({ type: 'turn.done', turnId: 'correction', status: 'ok' })
  assert.equal((await w.poll()).state, 'working')
  log.push({ type: 'turn.start', turnId: 'reply', inputId: 'correction' },
    { type: 'item.start', turnId: 'reply', kind: 'text', id: 'a' },
    { type: 'item.delta', id: 'a', text: 'Report saved.' },
    { type: 'turn.done', turnId: 'reply', status: 'ok' })
  assert.equal((await w.poll()).text, 'Report saved.')
})

test('an empty worker reply gets one continuation without repeating attachments', async () => {
  const log = fakeBrain(() => ({ items: [['command']] }))
  const r = await run(newTask('Report'), () => ({ text: 'Run report', attachments: [{}] }))
  assert.equal(r.state, 'done')
  const sends = log.calls.filter(c => c.method === 'session.deliver')
  assert.equal(sends.length, 2)
  assert.equal(sends[1].p.id, sends[0].p.id)
  assert.match(sends[1].p.data, /^\[Sangi recovery\]/)
  assert.deepEqual(sends[1].p.attachments, [])
})

test('activity extends the worker deadline, account updates do not', async t => {
  let time = 1000
  t.mock.method(Date, 'now', () => time)
  const log = fakeBrain(() => ({ items: [['text', 'Done']] }))
  const base = globalThis.fakeHelm
  let seq = 2
  globalThis.fakeHelm = async (method, p) => {
    if (method !== 'session.events' || p.tail) return base(method, p)
    time += HELM.turnTimeoutMs * 0.6
    const events = seq === 2 ? [log.events[0], { type: 'turn.start', seq, turnId: 'train', inputId: log.events[0].turnId }] : []
    events.push({ seq: ++seq, type: seq < 7 ? 'item.delta' : 'limits' })
    return { session: { status: 'working' }, events }
  }
  await assert.rejects(run(newTask('Long job'), () => ({ text: 'Train' })), /ran too long/)
  assert.equal(seq, 8)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(log.calls.filter(c => c.method === 'session.interrupt').length, 1)
})

test('a missing queue entry gets a short grace period and no duplicate send', async t => {
  let time = 0
  t.mock.method(Date, 'now', () => time)
  const calls = []
  globalThis.fakeHelm = async (method, p) => {
    if (method === 'session.events') return {
      session: { status: 'idle' },
      events: [{ seq: 1, type: 'turn.start', turnId: 'queued', messageId: 'm', queued: true }],
    }
    calls.push(method)
    return { found: false }
  }
  const w = watchTurn('chat', 'm', 0)
  await w.poll()
  time = 6000
  await w.poll(() => false)
  assert.equal(calls.length, 0)
  assert.equal((await w.poll()).state, 'working')
  time = 16000
  assert.equal((await w.poll()).state, 'failed')
  assert.deepEqual(calls, ['session.send-now'])
})

test('a turn that Helm wrongly calls cut off still gives its answer', async () => {
  HELM.cutGraceMs = 60
  const cut = { type: 'turn.done', turnId: 'a', status: 'interrupted', error: 'Codex closed this thread before the turn finished.' }
  const log = [{ type: 'turn.start', turnId: 'local', messageId: 'm' }, { type: 'turn.start', turnId: 'a', inputId: 'local' }, cut]
  let status = 'idle'
  globalThis.fakeHelm = async (method, p) => ({ session: { status }, events: log.map((e, i) => ({ ...e, seq: i + 1 })).slice(p.since) })
  const w = watchTurn('chat', 'm', 0)
  assert.equal((await w.poll()).state, 'working')
  // The same turn goes on. Helm does not close it a second time.
  log.push({ type: 'turn.start', turnId: 'a' }, { type: 'item.start', turnId: 'a', kind: 'text', id: 't' }, { type: 'item.delta', id: 't', text: 'Here you go' })
  status = 'working'
  await w.poll()
  await new Promise(r => setTimeout(r, 80))
  assert.equal((await w.poll()).state, 'working', 'it still works')
  status = 'idle'
  assert.equal((await w.poll()).state, 'working')
  await new Promise(r => setTimeout(r, 80))
  const r = await w.poll()
  assert.deepEqual([r.state, r.text], ['done', 'Here you go'])

  // A turn that is really gone is a failure, never silence.
  log.length = 3
  const gone = watchTurn('chat', 'm', 0)
  await gone.poll()
  await gone.poll()
  await new Promise(r => setTimeout(r, 80))
  const end = await gone.poll()
  assert.deepEqual([end.state, end.cut], ['failed', true])
})
