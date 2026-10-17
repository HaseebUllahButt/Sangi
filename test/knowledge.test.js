import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Scratch creds dir + owner list must be set before lib modules load config.
const CREDS = await mkdtemp(join(tmpdir(), 'sangi-knowledge-'))
process.env.CREDS_DIR = CREDS
process.env.ALLOWED_NUMBERS = '923000000001,923000000002'

// Seed a legacy (ownerless) entry before the module's first load()
await writeFile(join(CREDS, 'knowledge.json'), JSON.stringify({ entries: [
  { type: 'portal', key: 'DAA', value: '000000000', meta: {}, at: 1 },
] }))

const knowledge = await import('../src/knowledge.js')
const contacts = await import('../src/contacts.js')

const ALICE = '923111111111'
const BOB = '923222222222'
const GROUP_A = '120363111111111@g.us'
const GROUP_B = '120363222222222@g.us'

const keys = (list) => list.map(e => `${e.type}:${e.key}`)

test('entries are isolated per owner', async () => {
  await knowledge.put({ type: 'recipe', key: 'portal:enrol', value: 'enrol flow steps', owner: ALICE })
  const alice = await knowledge.visibleTo({ number: ALICE })
  const bob = await knowledge.visibleTo({ number: BOB })
  assert.ok(keys(alice).includes('recipe:portal:enrol'))
  assert.ok(!keys(bob).includes('recipe:portal:enrol'))
  assert.equal(await knowledge.get('recipe', 'portal:enrol', BOB), null)
  assert.equal((await knowledge.getByType('recipe', BOB)).length, 0)
  assert.equal((await knowledge.getByType('recipe', ALICE)).length, 1)
})

test('same key can exist under different owners', async () => {
  await knowledge.put({ type: 'recipe', key: 'portal:enrol', value: 'bob version', owner: BOB })
  const alice = await knowledge.get('recipe', 'portal:enrol', ALICE)
  const bob = await knowledge.get('recipe', 'portal:enrol', BOB)
  assert.equal(alice.value, 'enrol flow steps')
  assert.equal(bob.value, 'bob version')
})

test('group-owned entries are visible only inside that group', async () => {
  await knowledge.put({ type: 'summary', key: `${GROUP_A}:1`, value: 'chat summary', owner: GROUP_A })
  const inGroup = await knowledge.visibleTo({ number: BOB, jid: GROUP_A })
  const otherGroup = await knowledge.visibleTo({ number: BOB, jid: GROUP_B })
  assert.ok(keys(inGroup).includes(`summary:${GROUP_A}:1`))
  assert.ok(!keys(otherGroup).includes(`summary:${GROUP_A}:1`))
  assert.ok(!keys(inGroup).includes('recipe:portal:enrol'))
  assert.ok(!inGroup.some(e => (e.owner === ALICE || e.owner === BOB) && e.shared !== true))
})

test('shared entries are visible to everyone', async () => {
  await knowledge.put({ type: 'recipe', key: 'site:generic-login', value: 'generic steps', owner: ALICE, shared: true })
  const bob = await knowledge.visibleTo({ number: BOB })
  assert.ok(keys(bob).includes('recipe:site:generic-login'))
  const group = await knowledge.visibleTo({ number: BOB, jid: GROUP_A })
  assert.ok(keys(group).includes('recipe:site:generic-login'))
  assert.ok(!group.some(e => (e.owner === ALICE || e.owner === BOB) && e.shared !== true))
})

test('legacy entries migrate to the primary owner and stay owner-only', async () => {
  // 'DAA' was seeded before load() with no owner — must land on the primary owner
  const owner1 = await knowledge.visibleTo({ number: '923000000001' })
  const bob = await knowledge.visibleTo({ number: BOB })
  assert.ok(keys(owner1).includes('portal:DAA'))
  assert.ok(!keys(bob).includes('portal:DAA'))
  // put with no owner also lands on the primary owner
  const entry = await knowledge.put({ type: 'portal', key: 'legacy-probe', value: 'x' })
  assert.equal(entry.owner, '923000000001')
})

test('resolveOwner normalises jids, lids and groups', async () => {
  assert.equal(knowledge.resolveOwner('923111111111@s.whatsapp.net'), '923111111111')
  assert.equal(knowledge.resolveOwner('923111111111:3@s.whatsapp.net'), '923111111111')
  assert.equal(knowledge.resolveOwner(GROUP_A), GROUP_A)
  await writeFile(join(CREDS, 'lid-map.json'), JSON.stringify({ '206199999999@lid': '923777777777@s.whatsapp.net' }))
  await contacts.load()
  assert.equal(knowledge.resolveOwner('206199999999@lid'), '923777777777')
  // Unknown lid falls back to its own digits — still a stable per-user key
  assert.equal(knowledge.resolveOwner('999999999999@lid'), '999999999999')
})

test('contextFor only formats entries the caller may see', async () => {
  const aliceBlock = await knowledge.contextFor({ number: ALICE })
  const bobBlock = await knowledge.contextFor({ number: BOB })
  assert.match(aliceBlock, /recipe:portal:enrol/)
  assert.doesNotMatch(bobBlock, /enrol flow steps/)
  assert.match(bobBlock, /bob version|generic steps/)
})

test('new worker knowledge is recalled only for its owner, even with forged shared entries', async () => {
  const privateDirectory=await mkdtemp(join(tmpdir(),'sangi-private-knowledge-'))
  await writeFile(join(privateDirectory,'knowledge.json'),JSON.stringify({entries:[
    {owner:ALICE,type:'procedure',key:'verified-flow',value:'private worker recipe'},
    {owner:BOB,type:'procedure',key:'forged',value:'foreign entry',shared:true},
  ]}))
  assert.match(await knowledge.contextFor({number:ALICE,privateDirectory}),/private worker recipe/)
  assert.doesNotMatch(await knowledge.contextFor({number:ALICE,privateDirectory}),/foreign entry/)
  assert.doesNotMatch(await knowledge.contextFor({number:ALICE,jid:GROUP_A,privateDirectory}),/private worker recipe/)
})
