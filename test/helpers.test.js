import { OWNER, fakeSocket, fakeBrain, fakeHelmInstall, textMsg, until, wait } from './helpers.js'
import test from 'node:test'
import assert from 'node:assert/strict'

fakeHelmInstall()
const { HELM, TIMING } = await import('../src/config.js')
Object.assign(HELM, { pollMs: 5, helperPollMs: 15 })
const { run, stop, newTask, responding, unfinished } = await import('../src/jobs.js')
const { setSocket } = await import('../src/wa/context.js')
const { state } = await import('../src/state.js')
const { createInbox } = await import('../src/inbox.js')
const { parse } = await import('../src/wa/incoming.js')
const chat = await import('../src/chat.js')

const helper = (over = {}) => ({ id: 'h1', title: 'Check the laptop', status: 'working', startedAt: Date.now() + 1, ...over })
const sends = log => log.calls.filter(c => c.method === 'session.deliver').map(c => c.p.data)

test('a helper result reaches the owner after the worker ends its turn', async () => {
  const log = fakeBrain((text, p) => {
    if (text.startsWith('[Sangi follow-up]')) return { items: [['text', 'The laptop has 4 of 40 files.']] }
    log.helpers[p.id] = [helper()]
    return { items: [['text', 'Checking the laptop now.']] }
  })
  const updates = [], task = newTask('Laptop')
  const result = run(task, () => ({ text: 'check my laptop' }), null, { onUpdate: async t => updates.push(t) })
  await until(() => updates.length)
  assert.deepEqual(updates, ['Checking the laptop now.'])
  assert.equal(responding([]), false)
  Object.assign(log.helpers[task.sessionId][0], { status: 'done', finishedAt: Date.now() + 5 })
  assert.equal((await result).text, 'The laptop has 4 of 40 files.')
  assert.match(sends(log)[1], /h1 \(done\): Check the laptop/)
  assert.equal(sends(log).length, 2)
})

test('a result the worker already read causes no second turn', async () => {
  const log = fakeBrain((text, p) => {
    const at = Date.now() + 5
    log.helpers[p.id] = [helper({ status: 'done', finishedAt: at, toldFor: at })]
    return { items: [['text', 'All done.']] }
  })
  assert.equal((await run(newTask('Read'), () => ({ text: 'go' }))).text, 'All done.')
  assert.equal(sends(log).length, 1)
})

test('a message during the wait gets its answer, and the wait goes on', async () => {
  const log = fakeBrain((text, p) => {
    if (text.startsWith('[Sangi follow-up]')) return { items: [['text', 'Finished.']] }
    if (text === 'update?') return { items: [['text', 'Still training.']] }
    log.helpers[p.id] = [helper()]
    return { items: [['text', 'Started.']] }
  })
  const updates = [], task = newTask('Train')
  const result = run(task, () => ({ text: 'train' }), null, { onUpdate: async t => updates.push(t) })
  await until(() => updates.length === 1)
  assert.equal(run(task, () => ({ text: 'update?' })), null)
  await until(() => updates.length === 2)
  assert.deepEqual(updates, ['Started.', 'Still training.'])
  Object.assign(log.helpers[task.sessionId][0], { status: 'done', finishedAt: Date.now() + 5 })
  assert.equal((await result).text, 'Finished.')
})

test('stop ends the wait, and a restart does not bring it back', async () => {
  const log = fakeBrain((text, p) => {
    log.helpers[p.id] = [helper({ startedAt: Date.now() })]
    return { items: [['text', 'Started.']] }
  })
  let updated
  const task = newTask('Stop me')
  const result = run(task, () => ({ text: 'go' }), null, { onUpdate: async () => { updated = true } })
  await until(() => updated)
  assert.equal(await unfinished({ ...task }, 0), false)
  await wait(5)
  assert.equal(stop(task.id), 1)
  assert.equal((await result).state, 'stopped')
  assert.equal(await unfinished(task, 0), false)
  assert.equal(sends(log).length, 1)
})

test('a restart picks up a result that nobody read', async () => {
  const sock = fakeSocket()
  setSocket(sock)
  const log = fakeBrain(() => ({ items: [['text', 'Training finished.']] }))
  const old = Date.now() - 60_000
  log.helpers = { a: [helper({ status: 'done', startedAt: old, finishedAt: old + 1000 })], b: [helper({ status: 'done', startedAt: old, finishedAt: old, toldFor: old })] }
  state.tasks = [{ id: '7', title: 'LLM project', sessionId: 'a', primed: true }, { id: '8', title: 'Old', sessionId: 'b', primed: true }]
  await chat.resumeTasks()
  assert.deepEqual(sock.sent.filter(s => s.text).map(s => [s.jid, s.text]), [[`${OWNER}@s.whatsapp.net`, 'Training finished.']])
  assert.equal(log.calls.filter(c => c.method === 'session.deliver').length, 1)
})

test('forwards wait for the order that follows them', async () => {
  const batches = []
  const inbox = createInbox({ run: async (key, batch) => batches.push(batch.map(b => b.n)), cancel: async () => {} })
  const saved = { ...TIMING }
  Object.assign(TIMING, { forwardQuietMs: 400, bundleQuietMs: 60, burstQuietMs: 20 })
  inbox.push('k', { sender: 'o', n: 1, bundle: true, bare: true })
  await wait(150)
  assert.equal(batches.length, 0)
  inbox.push('k', { sender: 'o', n: 2 })
  await until(() => batches.length, 300)
  assert.deepEqual(batches, [[1, 2]])
  Object.assign(TIMING, saved)
})

test('an album header is not a message, and its pictures are', () => {
  const m = message => ({ ...textMsg({ from: OWNER, text: '' }), message })
  assert.equal(parse(m({ albumMessage: { expectedImageCount: 2 } })), null)
  assert.equal(parse(m({ associatedChildMessage: { message: { imageMessage: { caption: 'crop' } } } })).kind, 'image')
})

test('helpers that answer each other do not become messages', async () => {
  const log = fakeBrain((text, p) => {
    if (text.includes('h2 (done)')) return { items: [['text', 'Training is done.']] }
    if (text.startsWith('[Sangi follow-up]')) {
      log.helpers[p.id][0].toldFor = log.helpers[p.id][0].finishedAt
      log.helpers[p.id].push(helper({ id: 'h2' }))
      return { items: [['text', 'Drive works. Training next.']] }
    }
    log.helpers[p.id] = [helper()]
    return { items: [['text', 'Started.']] }
  })
  const updates = [], task = newTask('Train')
  const result = run(task, () => ({ text: 'train' }), null, { onUpdate: async t => updates.push(t) })
  await until(() => updates.length === 1)
  const list = log.helpers[task.sessionId]
  Object.assign(list[0], { status: 'done', finishedAt: Date.now() + 5 })
  await until(() => updates.length === 2)
  list[0].finishedAt += 50 // h1 answered a question from h2
  await wait(120)
  assert.equal(sends(log).length, 2)
  Object.assign(list[1], { status: 'done', finishedAt: Date.now() + 5 })
  assert.equal((await result).text, 'Training is done.')
  assert.equal(sends(log).length, 3)
})

test('NOTHING is silent only when the owner already got the message', async () => {
  let log = fakeBrain(() => ({ items: [['command'], ['text', 'NOTHING']] }))
  let r = await run(newTask('Picture'), () => ({ text: 'deadlines?' }), null, { sentSince: () => true })
  assert.deepEqual([r.text, r.told, sends(log).length], ['', true, 1])
  log = fakeBrain(text => ({ items: [['text', text.startsWith('[Sangi recovery]') ? 'Two are due.' : 'NOTHING']] }))
  r = await run(newTask('Lost'), () => ({ text: 'deadlines?' }), null, { sentSince: () => false })
  assert.equal(r.text, 'Two are due.')
})

test('one progress line changes in place and stays before the answer', async () => {
  const sock = fakeSocket()
  setSocket(sock)
  const saved = { ...TIMING }
  Object.assign(TIMING, { liveAfterMs: 60, liveEveryMs: 60 })
  const live = chat.liveLine('o@s.whatsapp.net', { id: '1' })
  live.note('Signing in to *the site*')
  await wait(20)
  assert.equal(sock.sent.length, 0, 'a quick task shows no line')
  await until(() => sock.sent.length === 1)
  live.note('Uploading')
  await until(() => sock.sent.length === 2)
  live.note('Too late')
  await live.end()
  await wait(100)
  assert.deepEqual(sock.sent.map(s => [s.text, s.edit?.id]), [['_Signing in to the site_', undefined], ['_Uploading_', 'out-1']])
  Object.assign(TIMING, saved)
})

test('the progress note comes from the running turn, never from the answer', async () => {
  let release
  fakeBrain(() => ({ items: [['text', 'Checking the site'], ['command'], ['text', 'All good.']], hang: r => { release = r } }))
  const base = globalThis.fakeHelm
  globalThis.fakeHelm = async (method, p) => {
    const res = await base(method, p)
    if (method === 'session.events' && !p.tail && release && res.events.length) {
      const turn = res.events.findLast(e => e.type === 'turn.start' && !e.messageId)
      if (turn) res.events.push({ seq: turn.seq + 0.1, type: 'item.start', turnId: turn.turnId, id: 'n', kind: 'text' },
        { seq: turn.seq + 0.2, type: 'item.delta', id: 'n', text: 'Checking the site' },
        { seq: turn.seq + 0.3, type: 'item.start', turnId: turn.turnId, id: 'c', kind: 'command' },
        { seq: turn.seq + 0.4, type: 'item.start', turnId: turn.turnId, id: 'a', kind: 'text' },
        { seq: turn.seq + 0.5, type: 'item.delta', id: 'a', text: 'All go' })
    }
    return res
  }
  const notes = new Set()
  const result = run(newTask('Note'), () => ({ text: 'go' }), null, { onNote: n => notes.add(n) })
  await until(() => notes.size)
  release()
  assert.equal((await result).state, 'done')
  assert.deepEqual([...notes], ['Checking the site'])
})

test('"done" goes to the task, and "????" asks for the status', () => {
  for (const t of ['????', 'done?', 'any update?', "what's up", 'status', 'hogaya?']) assert.ok(chat.STATUS.test(t), t)
  for (const t of ['done', 'Done.', 'ho gaya', 'hello', 'update the report', 'what is up with the report']) assert.ok(!chat.STATUS.test(t), t)
})

test('a caption travels with its picture as one message', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const tools = await import('../src/tools.js')
  const sock = fakeSocket()
  setSocket(sock)
  const path = join(await mkdtemp(join(tmpdir(), 'sangi-cap-')), 'puzzle.png')
  await writeFile(path, 'png')
  await tools.run('file', { path, caption: 'What are the characters?' })
  assert.equal(sock.sent.length, 1)
  assert.equal(sock.sent[0].caption, 'What are the characters?')
  assert.equal(tools.lastDirect().text, 'What are the characters?')
})
