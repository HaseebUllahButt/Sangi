// Short, light replies for when the brain errors out — raw opencode/HTTP
// errors never reach the user, they get one of these instead.

const GENERIC = [
  'Brain freeze — send that once more?',
  'Well, that broke. Try again in a sec?',
  'Something glitched on my end — one more time?',
  'My thinking cap fell off. Again please?',
]

const RATELIMIT = [
  "I'm being rate-limited right now — give me a minute or two.",
  'Too many requests at once — try me again in a bit.',
  'Hit a traffic jam on my side — ask again in a minute.',
]

const TIMEOUT = [
  'That took so long my brain clocked out. Try once more?',
  'My brain took a nap mid-thought — send it again?',
  'Lost the thread halfway through that one — again please?',
]

export function failureLine(err) {
  const kind = err?.kind
  if (kind === 'context') return 'Chat got a bit long, I compacted it — try again?'
  const pool = kind === 'ratelimit' ? RATELIMIT
    : kind === 'transient' ? TIMEOUT
    : GENERIC
  // Keep it short for WhatsApp, no em dash
  const msg = pool[Math.floor(Math.random() * pool.length)]
  // Add friendly hint if brain is down (connection)
  if (kind === 'transient' && String(err?.message || '').toLowerCase().includes('opencode')) {
    return 'Brain is resting for a sec, back in a moment. Try again?'
  }
  return msg
}
