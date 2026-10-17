import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sessionKey } from '../src/session-key.js'

test('group jids are unchanged', () => {
  assert.equal(sessionKey('120363111111111@g.us'), '120363111111111@g.us')
  assert.equal(sessionKey('120363111111111@g.us', '923000000001'), '120363111111111@g.us')
})

test('lid and phone jid canonicalize to the same phone key', () => {
  const fromLid = sessionKey('206199999999@lid', '923777777777')
  const fromPn = sessionKey('923777777777@s.whatsapp.net', '923777777777')
  assert.equal(fromLid, '923777777777@s.whatsapp.net')
  assert.equal(fromPn, '923777777777@s.whatsapp.net')
  assert.equal(fromLid, fromPn)
})

test('unresolved direct chat falls back to the raw jid', () => {
  assert.equal(sessionKey('206199999999@lid', ''), '206199999999@lid')
  assert.equal(sessionKey('206199999999@lid'), '206199999999@lid')
  assert.equal(sessionKey('923777777777@s.whatsapp.net'), '923777777777@s.whatsapp.net')
})
