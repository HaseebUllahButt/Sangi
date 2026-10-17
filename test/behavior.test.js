import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// behavior.js persists into CREDS_DIR, and the live one holds the running
// bot's standing preferences. Point it at a scratch dir before importing.
process.env.CREDS_DIR = mkdtempSync(join(tmpdir(), 'sangi-test-'))

const { maybeApply, forget, contextPart } = await import('../src/behavior.js')

test('an ordinary request is not captured as a standing preference', async () => {
  await forget()
  assert.equal(await maybeApply('in that message i meant code change, what did u make of it'), null)
  assert.equal(await maybeApply('send a message to 923001234567 saying the meeting moved'), null)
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
