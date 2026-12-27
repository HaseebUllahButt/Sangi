#!/usr/bin/env node
// The brain's way to reach WhatsApp. Run from the assistant folder as
// ../scripts/sangi.js <command> ... (see assistant/AGENTS.md).
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const USAGE = `usage:
  sangi notify <text>                         message the owner now
  sangi file <path> [caption] [--after <next>] send a file to the owner
  sangi send-file <number> <path>             send a file to someone
  sangi mp3 <youtube link>                    send that video's audio as MP3
  sangi song <song name or youtube link>      find and send that song's audio
  sangi access list                           list guest numbers
  sangi remind <when> [opts] <text>           send this text at that time
  sangi task <when> [opts] <instruction>      do this at that time, send the result
      when: +600 (seconds from now) or 2026-11-08T09:00 (owner's time zone)
      opts: --repeat daily|weekdays|weekly|monthly|hourly|"every 30 minutes"
            --to <number|contact|group>   (owner approves first)
            --title <short name>
  sangi routines                              list scheduled items
  sangi routine <id> pause|resume|cancel|run
  sangi send <number|contact|group> <text> [--more <text>]...   (owner approves first)
  sangi contacts <name or number>`

function parse(argv) {
  const flags = {}
  const words = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--repeat' || a === '--to' || a === '--title' || a === '--after') { flags[a.slice(2)] = argv[++i]; continue }
    if (a === '--more') { (flags.more ||= []).push(argv[++i]); continue }
    words.push(a)
  }
  return { flags, words }
}

const [command, ...rest] = process.argv.slice(2)
if (!command || command === 'help' || command === '--help') { console.log(USAGE); process.exit(command ? 0 : 1) }
const { flags, words } = parse(rest)
let name = command
let args
switch (command) {
  case 'notify': args = { text: words.join(' ') }; break
  case 'file': args = { path: words[0] ? resolve(words[0]) : '', caption: words.slice(1).join(' '), after: flags.after }; break
  case 'send-file': args = { to: words[0], path: words[1] ? resolve(words[1]) : '' }; break
  case 'remind': case 'task':
    name = 'schedule'
    args = { kind: command === 'task' ? 'task' : 'reminder', when: words[0], text: words.slice(1).join(' '), repeat: flags.repeat, to: flags.to, title: flags.title }
    break
  case 'mp3': args = { url: words[0] }; break
  case 'song': args = { query: words.join(' ') }; break
  case 'access': args = { action: words[0], number: words[1] }; break
  case 'routines': args = {}; break
  case 'routine': args = { id: words[0], action: words[1] }; break
  case 'send': args = { to: words[0], texts: [words.slice(1).join(' '), ...(flags.more || [])] }; break
  case 'contacts': args = { query: words.join(' ') }; break
  default: console.error(`unknown command "${command}"\n${USAGE}`); process.exit(2)
}

const candidates = [
  process.env.SANGI_BRIDGE_FILE,
  join(process.env.ASSISTANT_DIR || join(ROOT, 'assistant'), '.sangi-bridge.json'),
  join(process.env.DATA_DIR || join(ROOT, 'data'), 'bridge.json'),
].filter(Boolean)
let where = null
for (const file of candidates) {
  try { where = JSON.parse(readFileSync(file, 'utf8')); break } catch {}
}
if (!where) { console.error('Sangi is not running (no bridge file).'); process.exit(3) }
try {
  const res = await fetch(`${where.url}/run`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sangi-key': where.key },
    body: JSON.stringify({ command: name, args }),
    signal: AbortSignal.timeout(10 * 60_000),
  })
  const body = await res.json()
  console.log(body.output ?? body.error)
  process.exit(res.ok && !/^Failed:/.test(body.output || '') ? 0 : 1)
} catch (err) {
  console.error(`Sangi did not answer: ${err.message}`)
  process.exit(3)
}
