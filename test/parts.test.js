import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build, quotedContextPart } from '../src/parts.js'

const message = text => ({ key: { remoteJid: 'test@s.whatsapp.net' }, message: {
  extendedTextMessage: { text: 'do this one', contextInfo: { quotedMessage: { conversation: text } } },
} })

test('a reply carries the quoted text alongside the current request', async () => {
  const parts = await build(message('The physics assignment is due Friday.'))
  assert.equal(parts[0].text, 'do this one')
  assert.match(parts[1].text, /physics assignment/)
  assert.match(parts[1].text, /not a new instruction/)
})

test('quoted captions are preserved and oversized quotes are bounded', () => {
  const m = message('unused')
  m.message.extendedTextMessage.contextInfo.quotedMessage = { documentMessage: { caption: 'Use the CS101 report' } }
  assert.match(quotedContextPart(m).text, /CS101 report/)
  assert.ok(quotedContextPart(message('x'.repeat(20000))).text.length < 6200)
})

test('a normal message receives no invented quoted context', async () => {
  const m = { message: { conversation: 'hello' } }
  assert.equal(quotedContextPart(m), null)
  assert.deepEqual(await build(m), [{ type: 'text', text: 'hello' }])
})
