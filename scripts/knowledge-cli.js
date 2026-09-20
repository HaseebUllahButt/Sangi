// knowledge-cli.js — read/write a user's saved knowledge from the command line.
// This is how the brain persists something it figured out once (a site recipe,
// an automation flow, an account detail) so it never has to re-derive it.
//
// Usage:
//   node scripts/knowledge-cli.js put --owner <digits|jid> --type <t> --key <k> --value <v> [--meta '<json>'] [--shared]
//   node scripts/knowledge-cli.js get --owner <o> --type <t> --key <k>
//   node scripts/knowledge-cli.js list --owner <o> [--type <t>]
//   node scripts/knowledge-cli.js share --owner <o> --type <t> --key <k>
//   node scripts/knowledge-cli.js unshare --owner <o> --type <t> --key <k>
//
// Contract:
// - --owner is required and must be the requesting user's phone digits (or the
//   group jid for group-owned entries). Never write under another user's owner.
// - Prints ONE JSON line to stdout. Exit 0 on ok, 1 on fail.
// - --shared marks a pure procedure reusable by anyone. NEVER mark entries
//   containing credentials, keys, tokens or personal data as shared.

import * as knowledge from '../lib/knowledge.js'

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const has = (name) => process.argv.includes(`--${name}`)

const action = process.argv.slice(2).find(a => !a.startsWith('-'))
const out = { ok: false, action }
const fail = (msg, extra = {}) => { out.error = msg; Object.assign(out, extra); console.log(JSON.stringify(out)); process.exit(1) }
const done = (extra = {}) => { out.ok = true; Object.assign(out, extra); console.log(JSON.stringify(out)); process.exit(0) }

const owner = arg('owner')
const type = arg('type')
const key = arg('key')
if (!owner) fail('missing --owner (your own digits or group jid)')

await knowledge.load()

if (action === 'put') {
  if (!type || !key) fail('put needs --type and --key')
  const value = arg('value')
  if (value == null) fail('put needs --value')
  let meta = {}
  try { meta = JSON.parse(arg('meta', '{}')) } catch { fail('--meta must be valid JSON') }
  const entry = await knowledge.put({ type, key, value, meta, owner, shared: has('shared') })
  done({ entry })
}

if (action === 'get') {
  if (!type || !key) fail('get needs --type and --key')
  const entry = await knowledge.get(type, key, owner)
  if (!entry) fail('not found')
  done({ entry })
}

if (action === 'list') {
  const list = await knowledge.visibleTo({ number: owner, jid: owner })
  const filtered = type ? list.filter(e => e.type === type) : list
  done({ count: filtered.length, entries: filtered.map(e => ({ type: e.type, key: e.key, owner: e.owner, shared: e.shared, at: e.at })) })
}

if (action === 'share' || action === 'unshare') {
  if (!type || !key) fail(`${action} needs --type and --key`)
  // Only the literal owner may promote/demote an entry
  const mine = (await knowledge.all()).find(e => e.type === type && e.key === key && e.owner === knowledge.resolveOwner(owner))
  if (!mine) fail('not found (or not yours)')
  const saved = await knowledge.put({ type, key, value: mine.value, meta: mine.meta, owner, shared: action === 'share' })
  done({ entry: saved })
}

fail(`unknown action: ${action || '(none)'} — use put|get|list|share|unshare`)
