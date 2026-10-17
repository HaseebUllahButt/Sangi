import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// notes.js reads the creds dir through config.js at import time.
process.env.CREDS_DIR = await mkdtemp(join(tmpdir(), 'sangi-creds-'))
const notes = await import('../src/notes.js')

test('notes come back for the chat that recorded them', async () => {
  await notes.append('92300@s.whatsapp.net', 'portal job started for: "download lab 3"')
  await notes.append('92300@s.whatsapp.net', 'portal job done: downloaded | delivered files: Lab 3 Manual.docx, Lab 3 Notebook.ipynb')
  const ctx = await notes.contextFor('92300@s.whatsapp.net')
  assert.match(ctx, /Lab 3 Manual\.docx/)
  assert.match(ctx, /Lab 3 Notebook\.ipynb/)
})

test('notes are scoped to one chat', async () => {
  assert.equal(await notes.contextFor('99999@lid'), '')
})

test('clear drops the chat history', async () => {
  await notes.clear('92300@s.whatsapp.net')
  assert.equal(await notes.contextFor('92300@s.whatsapp.net'), '')
})

test('simultaneous worker completions preserve both notes', async () => {
  await Promise.all([
    notes.append('parallel-chat', 'PORTAL finished'),
    notes.append('parallel-chat', 'Calendar finished'),
  ])
  const context = await notes.contextFor('parallel-chat')
  assert.match(context, /PORTAL finished/)
  assert.match(context, /Calendar finished/)
})
