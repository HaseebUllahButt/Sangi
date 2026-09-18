// Command names and who may run them. Kept dependency-free so both the access
// policy and the command implementations can import it without a cycle.

// Control commands: owners only, everywhere, including inside groups.
export const OWNER_COMMANDS = new Set(['reset', 'activate', 'deactivate', 'groups', 'forget', 'restart', 'browser-test'])

// Harmless commands anyone may run in a group the bot is active in.
export const PUBLIC_COMMANDS = new Set(['help', 'status', 'whoami'])

export function parseCommand(text) {
  const value = String(text || '').trim()
  if (!value.startsWith('!')) return null
  const [word, ...rest] = value.slice(1).split(/\s+/)
  const name = word.toLowerCase()
  if (!name) return null
  return { name, args: rest.join(' ').trim() }
}

export function isOwnerCommand(name) {
  return OWNER_COMMANDS.has(name)
}

export function isKnownCommand(name) {
  return OWNER_COMMANDS.has(name) || PUBLIC_COMMANDS.has(name)
}
