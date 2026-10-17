// Exercises the access policy without touching WhatsApp or the network.
// CREDS_DIR keeps it off the live creds folder — it activates/deactivates
// groups as part of the run and would otherwise rewrite real state.
//
//   CREDS_DIR=/tmp/sangi-test ALLOWED_NUMBERS=923001234567,923001112233 node --test test/access.test.js
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.CREDS_DIR ||= mkdtempSync(join(tmpdir(), 'sangi-test-'))
process.env.ALLOWED_NUMBERS ||= '923001234567,923001112233'

const access = await import('../src/access.js')
const identity = await import('../src/identity.js')
const groups = await import('../src/groups.js')
const contacts = await import('../src/contacts.js')

// OWNER is the admin (first allowlist entry = default ADMIN_NUMBER).
// OWNER2 is trusted: DM access, auto-verified — but no control powers.
const OWNER = '923001234567'
const OWNER2 = '923001112233'
const GUEST = '923219998877'
const GROUP = '120363000000000000@g.us'
const OTHER_GROUP = '120363111111111111@g.us'

identity.adoptSocketUser({ id: '923009876543:3@s.whatsapp.net', lid: '111122223333444:3@lid' })

let passed = 0
let failed = 0

function check(label, actual, expected) {
  const ok = actual === expected
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  (got ${actual}, want ${expected})`}`)
}

function verdict(input) {
  return access.evaluate({ addressed: false, ...input })
}

// --- the bot's own phone and devices -------------------------------------
check('fromMe is ignored',
  verdict({ jid: `${OWNER}@s.whatsapp.net`, fromMe: true, senderPn: OWNER }).handle, false)
check('own linked device (:2) is ignored',
  verdict({ jid: GROUP, participant: '111122223333444:2@lid' }).handle, false)
check('own phone number jid is ignored',
  verdict({ jid: '923009876543@s.whatsapp.net', senderPn: '923009876543' }).handle, false)
check('status broadcast is ignored',
  verdict({ jid: 'status@broadcast', senderPn: OWNER }).handle, false)

// --- direct messages ------------------------------------------------------
check('owner DM is handled',
  verdict({ jid: `${OWNER}@s.whatsapp.net`, senderPn: OWNER, text: 'hi' }).handle, true)
check('second owner DM is handled',
  verdict({ jid: `${OWNER2}@s.whatsapp.net`, senderPn: OWNER2, text: 'hi' }).handle, true)
check('stranger DM enters onboarding',
  verdict({ jid: `${GUEST}@s.whatsapp.net`, senderPn: GUEST, text: 'hi' }).handle, true)
check('admin recognised via +92 formatting',
  verdict({ jid: `${OWNER}@s.whatsapp.net`, senderPn: `+${OWNER}`, text: 'hi' }).role, 'admin')
check('non-admin owner keeps DM access but stays non-admin',
  verdict({ jid: `${OWNER2}@s.whatsapp.net`, senderPn: OWNER2, text: 'hi' }).role, 'owner')
check('non-admin owner cannot run control commands in DM',
  verdict({ jid: `${OWNER2}@s.whatsapp.net`, senderPn: OWNER2, text: '!reset' }).handle, false)
check('admin CAN run control commands in DM',
  verdict({ jid: `${OWNER}@s.whatsapp.net`, senderPn: OWNER, text: '!reset' }).handle, true)

// --- inactive group -------------------------------------------------------
check('guest in inactive group is ignored',
  verdict({ jid: GROUP, participant: `${GUEST}@lid`, senderPn: GUEST, text: 'hello', addressed: true }).handle, false)
check('owner chat in inactive group is ignored',
  verdict({ jid: GROUP, participant: `${OWNER}@lid`, senderPn: OWNER, text: 'hello', addressed: true }).handle, false)
check('guest cannot activate',
  verdict({ jid: GROUP, participant: `${GUEST}@lid`, senderPn: GUEST, text: '!activate' }).handle, false)
check('non-admin owner cannot activate',
  verdict({ jid: GROUP, participant: `${OWNER2}@lid`, senderPn: OWNER2, text: '!activate' }).handle, false)
check('admin CAN activate',
  verdict({ jid: GROUP, participant: `${OWNER}@lid`, senderPn: OWNER, text: '!activate' }).handle, true)

// --- active group ---------------------------------------------------------
await groups.activate(GROUP)

check('guest addressing the bot is handled',
  verdict({ jid: GROUP, participant: `${GUEST}@lid`, senderPn: GUEST, text: '@bot hello', addressed: true }).handle, true)
check('guest NOT addressing the bot is ignored',
  verdict({ jid: GROUP, participant: `${GUEST}@lid`, senderPn: GUEST, text: 'just chatting', addressed: false }).handle, false)
check('owner addressing the bot is handled',
  verdict({ jid: GROUP, participant: `${OWNER}@lid`, senderPn: OWNER, text: 'hey', addressed: true }).handle, true)
check('guest !help is allowed',
  verdict({ jid: GROUP, participant: `${GUEST}@lid`, senderPn: GUEST, text: '!help' }).handle, true)
check('guest !reset is refused',
  verdict({ jid: GROUP, participant: `${GUEST}@lid`, senderPn: GUEST, text: '!reset' }).handle, false)
check('guest !reset notifies the sender',
  verdict({ jid: GROUP, participant: `${GUEST}@lid`, senderPn: GUEST, text: '!reset' }).notifySender, true)
check('admin !reset in group is allowed',
  verdict({ jid: GROUP, participant: `${OWNER}@lid`, senderPn: OWNER, text: '!reset' }).handle, true)
check('non-admin owner cannot run control commands',
  verdict({ jid: GROUP, participant: `${OWNER2}@lid`, senderPn: OWNER2, text: '!deactivate' }).handle, false)
check('non-admin cannot offboard other users',
  verdict({ jid: GROUP, participant: `${OWNER2}@lid`, senderPn: OWNER2, text: '!offboard 923219998877' }).handle, false)
check('admin CAN offboard a user',
  verdict({ jid: GROUP, participant: `${OWNER}@lid`, senderPn: OWNER, text: '!offboard 923219998877' }).handle, true)
check('guest !deactivate is refused',
  verdict({ jid: GROUP, participant: `${GUEST}@lid`, senderPn: GUEST, text: '!deactivate' }).handle, false)
check('other group still inactive',
  verdict({ jid: OTHER_GROUP, participant: `${GUEST}@lid`, senderPn: GUEST, text: 'hi', addressed: true }).handle, false)

// --- rate limiting --------------------------------------------------------
const SPAMMER = '923330001111'
let allowedCount = 0
for (let i = 0; i < 12; i++) {
  const v = verdict({ jid: GROUP, participant: `${SPAMMER}@lid`, senderPn: SPAMMER, text: `msg ${i}`, addressed: true })
  if (v.handle) allowedCount++
}
check('guest burst is capped at the per-minute limit', allowedCount, 4)

let ownerCount = 0
for (let i = 0; i < 12; i++) {
  const v = verdict({ jid: GROUP, participant: `${OWNER}@lid`, senderPn: OWNER, text: `msg ${i}`, addressed: true })
  if (v.handle) ownerCount++
}
check('admin is never rate limited', ownerCount, 12)

let owner2Count = 0
for (let i = 0; i < 12; i++) {
  const v = verdict({ jid: GROUP, participant: `${OWNER2}@lid`, senderPn: OWNER2, text: `msg ${i}`, addressed: true })
  if (v.handle) owner2Count++
}
check('non-admin owner is rate limited like a guest', owner2Count, 4)
check('a verified requester can stop work even after exhausting the group rate limit',
  verdict({ jid: GROUP, participant: `${OWNER2}@lid`, senderPn: OWNER2, text: '!stop', addressed: true }).handle, true)

// --- LID resolution -------------------------------------------------------
contacts.remember('555888@lid', OWNER)
check('admin recognised through the LID map',
  verdict({ jid: GROUP, participant: '555888@lid', text: '!groups' }).role, 'admin')

await groups.deactivate(GROUP)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
