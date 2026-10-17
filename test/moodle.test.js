import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Scratch creds dir must be set before lib modules load config. OPENCODE_URL
// points nowhere so register/unregister can't touch a live brain — the tool
// gating is exercised via the injectable liveNames param instead.
const CREDS = await mkdtemp(join(tmpdir(), 'sangi-moodle-'))
process.env.CREDS_DIR = CREDS
process.env.OPENCODE_URL = 'http://127.0.0.1:9'

const moodle = await import('../src/moodle.js')

const ALICE = '923111111111'
const BOB = '923222222222'

test('server naming is moodle-<digits>', () => {
  assert.equal(moodle.serverFor(ALICE), 'moodle-923111111111')
  assert.equal(moodle.serverFor(''), null)
  assert.ok(moodle.dirFor(ALICE).endsWith('moodle-mcp/923111111111'))
})

test('registry roundtrip survives reload', async () => {
  await moodle.register(ALICE, { user: 'alice.lms' })
  await moodle.register(BOB, { user: 'bob.lms' })
  assert.equal((await moodle.entryFor(ALICE)).user, 'alice.lms')
  assert.equal((await moodle.list())[BOB].server, 'moodle-923222222222')
})

test('tool map disables foreign and shared servers, keeps caller\'s', async () => {
  // live list: both users' servers + a stale shared `moodle`
  const live = ['moodle', 'moodle-923111111111', 'moodle-923222222222', 'unrelated']
  const tools = await moodle.toolMapFor(ALICE, live)
  assert.equal(tools['moodle_whoami'], false)
  assert.equal(tools['moodle_call_api'], false)
  assert.equal(tools['moodle-923222222222_whoami'], false)
  assert.equal(tools['moodle-923222222222_submit_assignment'], false)
  // caller's own tools untouched, non-moodle servers untouched
  assert.equal(tools['moodle-923111111111_whoami'], undefined)
  assert.equal(tools['unrelated_whoami'], undefined)
})

test('unregistered caller gets every moodle tool disabled', async () => {
  const live = ['moodle-923111111111', 'moodle-923222222222']
  const tools = await moodle.toolMapFor('923999999999', live)
  assert.equal(tools['moodle-923111111111_whoami'], false)
  assert.equal(tools['moodle-923222222222_call_api'], false)
  // unresolved sender — same result
  const none = await moodle.toolMapFor('', live)
  assert.equal(none['moodle-923111111111_whoami'], false)
})

test('registered-but-offline servers are still gated via registry', async () => {
  // live list has nothing moodle — registry alone must produce the gate
  const tools = await moodle.toolMapFor(BOB, ['unrelated'])
  assert.equal(tools['moodle-923111111111_whoami'], false)
  assert.equal(tools['moodle-923222222222_whoami'], undefined) // caller's own
})

test('registry-recorded tool lists are used for gating', async () => {
  // simulate a future package version where alice's server grew 'nuke_account'
  const r = await moodle.list()
  // register() overwrites the entry — patch the file directly instead
  const { writeFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  r[ALICE].tools = ['whoami', 'nuke_account']
  await writeFile(join(CREDS, 'moodle-users.json'), JSON.stringify(r))
  const tools = await moodle.toolMapFor(BOB, ['moodle-923111111111'])
  assert.equal(tools['moodle-923111111111_nuke_account'], false)
  // alice's own view is unaffected
  const own = await moodle.toolMapFor(ALICE, ['moodle-923111111111'])
  assert.equal(own?.['moodle-923111111111_nuke_account'], undefined)
  // restore real entry for the remaining tests
  r[ALICE].tools = undefined
  delete r[ALICE].tools
  await writeFile(join(CREDS, 'moodle-users.json'), JSON.stringify(r))
})

test('no moodle anywhere -> null (no tools field sent)', async () => {
  const fresh = await import('../src/moodle.js')
  // unregister both, then nothing to gate
  await fresh.unregister(ALICE)
  await fresh.unregister(BOB)
  assert.equal(await fresh.toolMapFor(ALICE, ['unrelated']), null)
})
