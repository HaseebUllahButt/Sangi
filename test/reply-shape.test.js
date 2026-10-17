import { test } from 'node:test'
import assert from 'node:assert/strict'
import { answerParts } from '../src/brain.js'

const text = (t) => ({ type: 'text', text: t })
const tool = () => ({ type: 'tool', tool: 'bash' })

test('a turn with no tools keeps everything it wrote', () => {
  const parts = [text('four.')]
  assert.deepEqual(answerParts(parts), parts)
})

test('narration written before a tool call is dropped', () => {
  const parts = [text('on it, checking now.'), tool(), text('no pak studies on your account.')]
  assert.deepEqual(answerParts(parts).filter((p) => p.type === 'text').map((p) => p.text), [
    'no pak studies on your account.',
  ])
})

test('narration between several tool calls is dropped too', () => {
  const parts = [text('looking.'), tool(), text('found the course, pulling files.'), tool(), text('sent.')]
  assert.deepEqual(answerParts(parts).filter((p) => p.type === 'text').map((p) => p.text), ['sent.'])
})

test('a turn ending on a tool never passes off narration as a result', () => {
  const parts = [text('queued it.'), tool()]
  assert.deepEqual(answerParts(parts), [])
})

test('trailing whitespace-only text is not treated as an answer', () => {
  const parts = [text('working on it.'), tool(), text('   ')]
  assert.deepEqual(answerParts(parts), [text('   ')])
})
