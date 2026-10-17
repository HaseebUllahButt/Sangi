// Command names and who may run them. Kept dependency-free so both the access
// policy and the command implementations can import it without a cycle.

// Control commands: admin only, everywhere, including inside groups.
export const ADMIN_COMMANDS = new Set(['reset', 'activate', 'deactivate', 'groups', 'forget', 'restart', 'browser-test', 'invite', 'offboard'])

// Harmless commands anyone may run in a group the bot is active in.
export const PUBLIC_COMMANDS = new Set(['help', 'status', 'whoami', 'stop'])

export function parseCommand(text) {
  const value = String(text || '').trim()
  if (!value.startsWith('!')) return null
  const [word, ...rest] = value.slice(1).split(/\s+/)
  const name = word.toLowerCase()
  if (!name) return null
  return { name, args: rest.join(' ').trim() }
}

export function isAdminCommand(name) {
  return ADMIN_COMMANDS.has(name)
}

export function isKnownCommand(name) {
  return ADMIN_COMMANDS.has(name) || PUBLIC_COMMANDS.has(name)
}

// Backwards-compatible aliases — old call sites keep working while the
// codebase moves from "owner" to "admin" terminology.
export const OWNER_COMMANDS = ADMIN_COMMANDS
export const isOwnerCommand = isAdminCommand

export function controlIntent(text, hasWork = false) {
  const value = String(text || '').replace(/@\d{5,20}\b/g, '').trim().toLowerCase().replace(/[.!?]+$/, '').trim()
  if (/^(?:!?stop|stop now|never ?mind|rehne do|bas karo)$/.test(value)) return 'stop'
  if (hasWork && /^cancel(?: that| it)?$/.test(value)) return 'stop'
  if (/^(?:!?status|still working|are you still working|what are you working on|progress|kya hua)$/.test(value)) return 'status'
  return null
}
