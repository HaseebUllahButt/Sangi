import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInbox } from '../src/inbox.js'
import { controlIntent } from '../src/command-spec.js'

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const tick = () => new Promise(resolve => setImmediate(resolve))
async function until(check) {
  const deadline = Date.now() + 1500
  while (!check()) {
    if (Date.now() >= deadline) assert.fail('inbox did not settle')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('a burst of fragments becomes one ordered request without acknowledgement messages', async () => {
  const batches = []
  const inbox = createInbox({ debounceMs: 10, run: batch => batches.push(batch) })
  for (const item of ['get assignments', 'only overdue', 'include the due dates']) inbox.push('chat', item, { owner: 'a' })
  await until(() => batches.length === 1)
  assert.deepEqual(batches, [['get assignments', 'only overdue', 'include the due dates']])
})

test('requests with different owners or authorization groups never combine', async () => {
  const batches = []
  const inbox = createInbox({ debounceMs: 5, run: batch => batches.push(batch) })
  inbox.push('group', 'mine', { owner: 'a', group: 'a:admin' })
  inbox.push('group', 'also mine', { owner: 'b', group: 'b:verified' })
  inbox.push('group', 'changed role', { owner: 'b', group: 'b:owner' })
  await until(() => batches.length === 3)
  assert.deepEqual(batches, [['mine'], ['also mine'], ['changed role']])
})

test('commands are ordered barriers and another chat remains responsive', async () => {
  const held = deferred()
  const batches = []
  const inbox = createInbox({ debounceMs: 0, run: async batch => {
    batches.push(batch)
    if (batch[0] === 'long work') await held.promise
  } })
  inbox.push('a', 'long work', { owner: 'a' })
  await tick()
  inbox.push('a', '!reset', { owner: 'a', mergeable: false })
  inbox.push('a', 'new request', { owner: 'a' })
  inbox.push('b', 'hello', { owner: 'b' })
  await tick()
  assert.deepEqual(batches, [['long work'], ['hello']])
  assert.equal(inbox.status('a', 'a').queued, 2)
  held.resolve()
  await until(() => batches.length === 4)
  assert.deepEqual(batches.slice(2), [['!reset'], ['new request']])
})

test('stop aborts only the requester, clears their queued work, and waits for server acknowledgement', async () => {
  const work = deferred()
  const serverAbort = deferred()
  const batches = []
  let signal
  const inbox = createInbox({ debounceMs: 0, cancel: () => serverAbort.promise,
    run: async (batch, turn) => {
      batches.push(batch)
      if (batch[0] === 'running') { signal = turn.signal; await work.promise }
    } })
  inbox.push('group', 'running', { owner: 'a' })
  await tick()
  inbox.push('group', 'cancel me too', { owner: 'a' })
  inbox.push('group', 'keep my request', { owner: 'b' })
  assert.equal(inbox.status('group', 'b').running, false)
  const stop = inbox.stop('group', 'a')
  assert.equal(signal.aborted, true)
  work.resolve()
  await tick()
  assert.equal(batches.length, 1, 'new work must wait for the abort acknowledgement')
  serverAbort.resolve()
  assert.deepEqual(await stop, { running: true, queued: 1 })
  await until(() => batches.length === 2)
  assert.deepEqual(batches[1], ['keep my request'])
})

test('another requester cannot abort active work in a shared chat', async () => {
  const held = deferred()
  let signal, aborted = false
  const inbox = createInbox({ debounceMs: 0, cancel: () => { aborted = true },
    run: async (_, turn) => { signal = turn.signal; await held.promise } })
  inbox.push('group', 'work', { owner: 'a' })
  await tick()
  assert.equal(inbox.status('group', 'b'), null)
  assert.deepEqual(await inbox.stop('group', 'b'), { running: false, queued: 0 })
  assert.equal(signal.aborted, false)
  assert.equal(aborted, false)
  held.resolve()
})

test('stopping work before the quiet window prevents it from executing', async () => {
  let calls = 0
  const inbox = createInbox({ debounceMs: 20, run: () => { calls++ } })
  inbox.push('a', 'do this', { owner: 'a' })
  assert.deepEqual(await inbox.stop('a', 'a'), { running: false, queued: 1 })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(calls, 0)
})

test('control recognition stays narrow and cancellation of real-world items still reaches the agent', () => {
  for (const text of ['stop', 'Stop now.', '!stop', '@923001234567 stop', 'never mind', 'rehne do']) assert.equal(controlIntent(text), 'stop')
  assert.equal(controlIntent('cancel that', true), 'stop')
  for (const text of ['cancel that', 'cancel my appointment', 'stop using emojis', 'what is a status code?']) assert.equal(controlIntent(text), null)
  assert.equal(controlIntent('still working?'), 'status')
})
