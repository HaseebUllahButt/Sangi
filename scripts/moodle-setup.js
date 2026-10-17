// moodle-setup.js — link (or unlink) a WhatsApp user's Moodle account.
//
// Each linked user gets a dedicated `moodle-<digits>` MCP server on the brain,
// spawned with its own XDG_CACHE_HOME so its token, cert chain and downloads
// stay isolated. Registration is live (POST /mcp) — no restart.
//
// Usage:
//   MOODLE_USER=<u> MOODLE_PASS=<p> node scripts/moodle-setup.js --digits <n>
//   MOODLE_TOKEN=<t>                        node scripts/moodle-setup.js --digits <n>
//   node scripts/moodle-setup.js --digits <n> --remove
//
// Contract:
// - Credentials come only through env vars, never CLI args, files or logs.
// - Prints ONE JSON line to stdout. Exit 0 on ok, 1 on fail.

import { spawnSync, spawn } from 'node:child_process'
import { writeFile, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import * as moodle from '../src/moodle.js'

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const has = (name) => process.argv.includes(`--${name}`)

const out = { ok: false }
const fail = (msg, extra = {}) => { out.error = msg; Object.assign(out, extra); console.log(JSON.stringify(out)); process.exit(1) }
const done = (extra = {}) => { out.ok = true; Object.assign(out, extra); console.log(JSON.stringify(out)); process.exit(0) }

const digits = String(arg('digits') || '').replace(/[^0-9]/g, '')
if (!digits) fail('missing --digits <the requesting user\'s number>')

const url = process.env.MOODLE_URL || 'https://lms.nust.edu.pk'
const host = new URL(url).host
const cacheDir = moodle.dirFor(digits)
const tokenFile = join(cacheDir, 'moodle-mcp', `${host}.token.json`)

await moodle.load()

if (has('remove')) {
  const existed = await moodle.unregister(digits)
  await rm(tokenFile, { force: true })
  done({ removed: existed, server: moodle.serverFor(digits) })
}

// Register path: get a token into the user's own cache dir, then verify it.
await mkdir(join(cacheDir, 'moodle-mcp'), { recursive: true })

const env = {
  ...process.env,
  MOODLE_URL: url,
  XDG_CACHE_HOME: cacheDir,
  // uvx resolves tools from PATH; HOME keeps uv's own cache shared
}

if (process.env.MOODLE_TOKEN) {
  await writeFile(tokenFile, JSON.stringify({ url, token: process.env.MOODLE_TOKEN }))
} else {
  const user = process.env.MOODLE_USER
  const pass = process.env.MOODLE_PASS
  if (!user || !pass) fail('set MOODLE_USER + MOODLE_PASS (or MOODLE_TOKEN) in env')
  // `moodle-mcp login` mints a web-service token AND patches the host's broken
  // TLS chain — doing this by hand would miss the intermediate cert.
  const r = spawnSync('uvx', ['moodle-mcp', 'login'], { env, encoding: 'utf8', timeout: 60_000 })
  const line = `${r.stdout || ''} ${r.stderr || ''}`.replace(/[^\x20-\x7e\n]/g, '')
  if (r.status !== 0 || !/Logged in as/i.test(line)) {
    fail('moodle login failed', { detail: line.trim().slice(0, 200) })
  }
}

// Verify the token actually works and grab the account name for the registry.
const who = spawnSync('uvx', ['moodle-mcp', '--json', 'whoami'], { env, encoding: 'utf8', timeout: 30_000 })
let account = ''
try { account = JSON.parse(who.stdout || '{}').username || JSON.parse(who.stdout || '{}').fullname || '' } catch {}
if (who.status !== 0) fail('token saved but whoami failed', { detail: String(who.stderr || '').slice(0, 200) })

// Ask the server itself which tools it exposes (stdio MCP handshake). The
// registry stores this list so the per-user tool gate still covers everything
// if the package ever grows a new tool.
function listTools() {
  return new Promise((resolve) => {
    const child = spawn('uvx', ['moodle-mcp', 'serve'], { env, stdio: ['pipe', 'pipe', 'ignore'] })
    let buf = ''
    const timer = setTimeout(() => { child.kill(); resolve([]) }, 20_000)
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id === 1 && msg.result) {
          send({ jsonrpc: '2.0', method: 'notifications/initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
        } else if (msg.id === 2 && msg.result) {
          clearTimeout(timer)
          child.kill()
          resolve((msg.result.tools || []).map((t) => t.name).filter(Boolean))
          return
        }
      }
    })
    child.on('error', () => { clearTimeout(timer); resolve([]) })
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'moodle-setup', version: '1.0' } } })
  })
}

const tools = await listTools()
const entry = await moodle.register(digits, { user: account, tools })
done({ server: entry.server, moodleUser: account, tools: tools.length })
