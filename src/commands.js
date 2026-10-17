import { OWNER_NUMBERS, RESTART_EXIT_CODE } from './config.js'
import { isGroup } from './jid.js'
import * as groups from './groups.js'
import * as behavior from './behavior.js'
import * as reminders from './reminders.js'
import * as invite from './invite.js'
import * as access from './access.js'
import { deleteSession } from './brain.js'
import * as notes from './notes.js'
import { sendText } from './messaging.js'
import { parseCommand, isAdminCommand } from './command-spec.js'
import { work } from './work.js'
import { textPart } from './brain.js'

// One table of commands instead of a chain of if-blocks. Access is already
// decided in access.js, so a handler here can assume the sender is permitted.

const startedAt = Date.now()
const registry = new Map()

function define(name, { summary, groupOnly = false, run }) {
  registry.set(name, { name, summary, groupOnly, run })
}

define('status', {
  summary: 'bot status',
  run: async ({ jid, quoted }) => {
    const minutes = Math.round((Date.now() - startedAt) / 60000)
    const scope = isGroup(jid)
      ? groups.isActive(jid) ? 'active in this group' : 'not active in this group'
      : 'direct chat'
    await sendText(jid, `Online for ${minutes} min. ${scope}. Private execution per user.`, quoted)
  },
})

define('whoami', {
  summary: 'show how I recognise you',
  run: async ({ jid, quoted, number, role }) => {
    await sendText(
      jid,
      `You are ${number || '(number not resolved)'}, ${role}.` +
        (role === 'admin' ? '\nYou can run the admin commands.' : '\nControl commands are admin-only.'),
      quoted,
    )
  },
})

define('help', {
  summary: 'this message',
  run: async ({ jid, quoted, role }) => {
    const lines = ['Commands:']
    for (const cmd of registry.values()) {
      if (cmd.groupOnly && !isGroup(jid)) continue
      if (isAdminCommand(cmd.name) && role !== 'admin') continue
      lines.push(`!${cmd.name} — ${cmd.summary}`)
    }
    lines.push('')
    lines.push('"remind me in 10 min to <thing>" or "remind me at 5pm <thing>". I ping you later.')
    lines.push('During work: "still working?" for status, "stop" to end your current turn.')
    lines.push('In a private chat: "forget my preferences" clears your saved reply preferences.')
    lines.push('')
    lines.push('Everything else goes to the AI agent: text, images, voice notes and files.')
    if (isGroup(jid)) lines.push('In a group, mention me or reply to me and I answer.')
    await sendText(jid, lines.join('\n'), quoted)
  },
})

define('reset', {
  summary: 'clear my memory of this conversation',
  run: async ({ jid, quoted, sessionId, getBackend }) => {
    await deleteSession(sessionId || jid, await getBackend())
    await notes.clear(sessionId || jid)
    await sendText(jid, 'Conversation memory cleared.', quoted)
  },
})

define('forget', {
  summary: 'drop my standing preferences',
  run: async ({ jid, quoted, sessionId }) => {
    await behavior.forget(sessionId || jid)
    await sendText(jid, 'Standing preferences cleared.', quoted)
  },
})

define('activate', {
  summary: 'switch me on in THIS group',
  groupOnly: true,
  run: async ({ jid, quoted }) => {
    const changed = await groups.activate(jid)
    await sendText(
      jid,
      changed
        ? 'Activated. Anyone here can talk to me now, mention me or reply to me. Control commands stay with the admin.'
        : 'Already active here.',
      quoted,
    )
  },
})

define('deactivate', {
  summary: 'switch me off in THIS group',
  groupOnly: true,
  run: async ({ jid, quoted }) => {
    const changed = await groups.deactivate(jid)
    await sendText(jid, changed ? 'Deactivated. I will stay quiet here.' : 'I was not active here.', quoted)
  },
})

define('browser-test', {
  summary: 'check persistent browser auth state',
  run: async ({ jid, quoted, number, role, sessionId, getBackend }) => {
    if (isGroup(jid)) { await sendText(jid, 'Check your private browser in a direct chat.', quoted); return }
    const backend = await getBackend()
    let release
    const acknowledged = new Promise(resolve => { release = resolve })
    try {
      await work.start({ owner: number, scope: sessionId, tenant: backend.id, kind: 'web', request: {
        backend, jid, quoted, acknowledged,
        prompt: 'Use the browser tool to open https://example.com/. Increment the localStorage counter sangi-persistence-check. Report the page title and counter. Make no other external actions.',
        parts: [textPart(`[Access role: ${role} | number: ${number}]`)],
      } })
      await sendText(jid, 'The private browser check is queued.', quoted)
    } finally { release() }
  },
})

define('groups', {
  summary: 'list groups I am active in',
  run: async ({ jid, quoted }) => {
    const list = groups.list().map((g) => g.split('@')[0]).join('\n') || '(none)'
    await sendText(jid, `Active groups:\n${list}`, quoted)
  },
})

define('restart', {
  summary: 'restart bot to apply config changes',
  run: async ({ jid, quoted }) => {
    await sendText(jid, 'Restarting to apply new config...', quoted)
    setTimeout(() => process.exit(RESTART_EXIT_CODE), 800)
  },
})

// --- user management: admin only ------------------------------------------
// These are the ONLY paths that add or remove users. They sit inside the
// admin-command gate below, so a non-admin can never reach them — there is
// no other message path that calls createCode or offboardNumber.

define('invite', {
  summary: 'create an invite code: !invite <code> [maxUses]',
  run: async ({ jid, quoted, args }) => {
    const [code, max] = String(args || '').trim().split(/\s+/)
    if (!code) {
      await sendText(jid, 'Usage: !invite <code> [maxUses]', quoted)
      return
    }
    const created = await invite.createCode(code, Math.max(1, parseInt(max, 10) || 10))
    await sendText(jid, `Invite code *${created}* created (max ${Math.max(1, parseInt(max, 10) || 10)} uses).`, quoted)
  },
})

define('offboard', {
  summary: 'remove a user: !offboard <number>',
  run: async ({ jid, quoted, args }) => {
    const target = String(args || '').trim()
    if (!target) {
      await sendText(jid, 'Usage: !offboard <number>', quoted)
      return
    }
    const res = await access.offboardNumber(target)
    await sendText(jid, res.ok ? `Offboarded ${target}. Their context is stashed for a later re-verify.` : `Could not offboard ${target}: ${res.reason || 'failed'}.`, quoted)
  },
})

// Returns true when the text was handled as a command or a reminder.
export async function dispatch({ jid, text, quoted, role, number, sessionId = jid, getBackend }) {
  const parsed = parseCommand(text)
  if (parsed) {
    const cmd = registry.get(parsed.name)
    if (!cmd) {
      await sendText(jid, `Unknown command !${parsed.name}. Try !help.`, quoted)
      return true
    }
    if (cmd.groupOnly && !isGroup(jid)) {
      await sendText(jid, `!${cmd.name} only works inside a group.`, quoted)
      return true
    }
    // Admin commands are blocked for non-admins in ANY context (DM or group).
    // Defense in depth: access.js already blocks in groups, but DMs must be
    // blocked here too. guest_unverified never reaches this point, and owners,
    // verified users and guests are all equally refused.
    if (isAdminCommand(parsed.name) && role !== 'admin') {
      await sendText(jid, `!${parsed.name} is admin-only.`, quoted)
      return true
    }
    await cmd.run({ jid, quoted, role, number, args: parsed.args, sessionId, getBackend })
    return true
  }

  if (/^remind\b/i.test(String(text || '').trim())) {
    const parsedReminder = reminders.parse(text)
    if (!parsedReminder || !parsedReminder.text) {
      await sendText(jid, 'Remind you of what? Try "remind me in 10 min to call mom" or "remind me at 5pm to water plants".', quoted)
      return true
    }
    await reminders.schedule(jid, parsedReminder.due, parsedReminder.text)
    const at = new Date(parsedReminder.due).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    await sendText(jid, `Set. I'll ping you at ${at}: ${parsedReminder.text}`, quoted)
    return true
  }

  return false
}

export function ownerCount() {
  return OWNER_NUMBERS.length
}
