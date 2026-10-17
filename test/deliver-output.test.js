import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { setSocket } from '../src/context.js'
import { deliver } from '../src/deliver.js'

const sent = []
setSocket({ sendMessage: async (jid, content) => { sent.push(content.text); return { key: { id: String(sent.length) } } } })
after(() => setSocket(null))

test('an empty result is not delivered as Done', async () => {
  sent.length = 0
  await deliver('test-chat', {})
  assert.equal(sent.length, 1)
  assert.match(sent[0], /can't confirm/)
  assert.doesNotMatch(sent[0], /^done/i)
})

test('a failed website request keeps the actual blocker instead of claiming a page was made', async () => {
  sent.length = 0
  await deliver('test-chat', { text: 'Publishing failed because the account is not connected.' }, undefined, { linkOnly: true })
  assert.deepEqual(sent, ['Publishing failed because the account is not connected.'])
})

test('a normal text answer is delivered exactly once', async () => {
  sent.length = 0
  await deliver('test-chat', { text: 'Two assignments are overdue.', files: [], images: [] })
  assert.deepEqual(sent, ['Two assignments are overdue.'])
})
