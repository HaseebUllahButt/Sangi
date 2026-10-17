import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const scratch = await mkdtemp(join(tmpdir(), 'sangi-paths-'))
process.env.CREDS_DIR = scratch
process.env.WORKSPACE_DIR = join(scratch, 'outputs')
await writeFile(join(scratch, 'force-unverified.json'), JSON.stringify({ numbers: ['923001234567'] }))
const { ROOT, DIRS } = await import('../src/config.js')
const alias = await import('../src/alias.js')
const invite = await import('../src/invite.js')
const access = await import('../src/access.js')

test('source relocation keeps runtime paths anchored at the repository root', () => {
  assert.equal(ROOT, dirname(dirname(fileURLToPath(import.meta.url))))
  assert.equal(DIRS.taskQueue, join(ROOT, 'task-queue'))
  assert.equal(DIRS.creds, scratch)
  assert.equal(DIRS.workspace, join(scratch, 'outputs'))
})

test('identity, invites, and offboarding use the configured state directory', async () => {
  assert.equal(access.isForceUnverified('923001234567'), true)
  await alias.setName('923001234567', 'Atlas')
  await alias.load()
  assert.equal(alias.getName('923001234567'), 'Atlas')
  await writeFile(join(scratch, 'verified.json'), JSON.stringify({ numbers: ['923001234567'] }))
  await invite.load()
  assert.equal(invite.isVerified('923001234567'), true)
})
