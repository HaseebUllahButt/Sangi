import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attachmentManifest } from '../src/reply.js'
import { failureLine } from '../src/failure.js'

test('attachment manifests accept spaces and deduplicate without leaking paths into prose', () => {
  assert.deepEqual(attachmentManifest('Two files.\n<attachments>["/tmp/Lab 3.pdf","/tmp/Lab 3.pdf"]</attachments>'), {
    text: 'Two files.', paths: ['/tmp/Lab 3.pdf'],
  })
  assert.deepEqual(attachmentManifest('Just an answer.'), { text: 'Just an answer.', paths: [] })
})

test('broken attachment metadata is rejected rather than sent as text', () => {
  for (const value of ['<attachments>bad</attachments>', '<attachments>["relative.pdf"]</attachments>',
    '<attachments>{}</attachments>', '<attachments>["/tmp/test.pdf"]',
    '<attachments>[]</attachments> leaked', '<attachments>[]</attachments><attachments>[]</attachments>']) {
    assert.throws(() => attachmentManifest(value), /Invalid attachment/)
  }
})

test('uncertain-action errors never advise repeating the action', () => {
  const text = failureLine({ kind: 'partial' })
  assert.match(text, /haven't repeated/)
  assert.doesNotMatch(text, /try again|send.*again/i)
  assert.doesNotMatch(failureLine({ kind: 'context' }), /compacted/i)
})
