import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// behavior.js persists into CREDS_DIR, and the live one holds the running
// bot's standing preferences. Point it at a scratch dir before importing.
process.env.CREDS_DIR = mkdtempSync(join(tmpdir(), 'sangi-test-'))
process.env.ALLOWED_NUMBERS = '923001234567'

const { maybeApply, forget, contextPart, load } = await import('../src/behavior.js')

test('an ordinary request is not captured as a standing preference', async () => {
  await forget()
  assert.equal(await maybeApply('in that message i meant code change, what did u make of it'), null)
  assert.equal(await maybeApply('send a message to 923179546264 saying the meeting moved'), null)
  assert.equal(await maybeApply('can you update the readme and message me when done'), null)
  assert.equal(contextPart(), null)
})

test('a real style instruction is captured', async () => {
  await forget()
  assert.equal(await maybeApply('from now on never use emoji in your replies'), 'from now on never use emoji in your replies')
  assert.ok(contextPart().text.includes('never use emoji'))
  await forget()
})

test('a long paragraph is a task, not a preference', async () => {
  await forget()
  assert.equal(await maybeApply('always make sure your replies are short '.repeat(10)), null)
  await forget()
})

test('short natural preferences survive reload and stay scoped to their own chat', async () => {
  await maybeApply('keep it short', 'alice')
  await maybeApply('reply in Urdu', 'bob')
  await load()
  assert.match(contextPart('alice').text, /keep it short/)
  assert.doesNotMatch(contextPart('alice').text, /Urdu/)
  assert.match(contextPart('bob').text, /Urdu/)
  assert.equal(contextPart('group@g.us'), null)
  await forget('alice')
  assert.equal(contextPart('alice'), null)
  assert.match(contextPart('bob').text, /Urdu/)
})

test('repeating an older preference makes it the latest instruction', async () => {
  await maybeApply('reply in Urdu', 'language')
  await maybeApply('reply in English', 'language')
  await maybeApply('reply in Urdu', 'language')
  const lines = contextPart('language').text.split('\n')
  assert.equal(lines.at(-1), '- reply in Urdu')
})

test('task clauses and credentials never become standing preferences', async () => {
  assert.equal(await maybeApply('keep your replies short and send me my assignments', 'mixed'), 'keep your replies short')
  assert.doesNotMatch(contextPart('mixed').text, /assignments/)
  assert.equal(await maybeApply('never include your API key in replies', 'sensitive'), null)
  assert.equal(contextPart('sensitive'), null)
})

test('legacy global preferences migrate only into the original admin private chat', async () => {
  await writeFile(join(process.env.CREDS_DIR, 'behavior.json'), JSON.stringify({ notes: ['keep your replies brief'] }))
  await load()
  assert.match(contextPart('923001234567@s.whatsapp.net').text, /brief/)
  assert.equal(contextPart('another-user'), null)
  assert.equal(contextPart('group@g.us'), null)
})
