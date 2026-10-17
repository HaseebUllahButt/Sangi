import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = await mkdtemp(join(tmpdir(), 'sangi-handler-'))
process.env.CREDS_DIR = join(root, 'creds')
process.env.WORKSPACE_DIR = join(root, 'outputs')
process.env.ALLOWED_NUMBERS = '923001234567'
process.env.ADMIN_NUMBER = '923001234567'
process.env.BRAIN_MODEL = 'test/handler'
process.env.BRAIN_FALLBACK_MODELS = ''
const requests = []
const aborts = []
let held
let sessions = 0
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const input = raw ? JSON.parse(raw) : {}
  const reply = (value, target = res) => { target.setHeader('content-type', 'application/json'); target.end(JSON.stringify(value)) }
  if (req.url === '/session') return reply({ id: `session-${++sessions}` })
  if (req.url === '/mcp') return reply({})
  if (req.method === 'GET') return reply([])
  if (req.url.endsWith('/abort')) {
    aborts.push(req.url)
    if (held && !held.destroyed) reply({ info: { finish: 'stop' }, parts: [{ type: 'text', text: 'Late result.' }] }, held)
    return reply(true)
  }
  requests.push({ path: req.url, ...input })
  if (input.parts?.some(part => part.text === 'long lookup')) { held = res; return }
  reply({ info: { finish: 'stop' }, parts: [{ type: 'text', text: 'The requested result.' }] })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
process.env.OPENCODE_URL = `http://127.0.0.1:${server.address().port}`
const { DIRS, FILES } = await import('../src/config.js')
DIRS.logs = join(root, 'logs')
FILES.incomingLog = join(DIRS.logs, 'incoming.jsonl')
FILES.lastMessage = join(DIRS.logs, 'last-message.json')
await mkdir(process.env.CREDS_DIR, { recursive: true })
const { setSocket } = await import('../src/context.js')
const { attach } = await import('../src/handler.js')
const sent = []
const sock = {
  ev: new EventEmitter(),
  sendMessage: async (jid, content) => { sent.push({ jid, ...content }); return { key: { id: `reply-${sent.length}` } } },
  sendPresenceUpdate: async () => {},
  readMessages: async () => {},
}
setSocket(sock)
attach(sock, { tenantProvider: async () => null, jobs: { list: async () => [], cancel: async () => 0 } })
after(() => { setSocket(null); server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
let messageId = 0
function receive(text, quote = null) {
  const m = { key: { id: `incoming-${++messageId}`, remoteJid: '923001234567@s.whatsapp.net', senderPn: '923001234567' },
    message: quote ? { extendedTextMessage: { text, contextInfo: { stanzaId: 'old-reference', quotedMessage: { conversation: quote } } } } : { conversation: text } }
  sock.ev.emit('messages.upsert', { type: 'notify', messages: [m] })
}
async function until(check) {
  const deadline = Date.now() + 4000
  while (!check()) {
    if (Date.now() > deadline) assert.fail('handler did not settle')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

test('the actual incoming-message flow batches fragments, preserves quotes, and handles status/stop during tool work', async () => {
  receive('get my assignments')
  receive('only overdue')
  await until(() => sent.length === 1)
  assert.equal(requests.length, 1)
  assert.ok(requests[0].parts.some(part => part.text === 'get my assignments'))
  assert.ok(requests[0].parts.some(part => part.text === 'only overdue'))

  receive('this one', 'CS101: Assignment 2')
  await until(() => sent.length === 2)
  assert.equal(requests.length, 2)
  assert.ok(requests[1].parts.some(part => part.text?.includes('CS101: Assignment 2')))
  assert.equal(requests[0].path, requests[1].path)

  receive('long lookup')
  await until(() => held)
  const before = requests.length
  receive('still working?')
  await until(() => sent.some(message => message.text?.startsWith('Still working')))
  assert.equal(requests.length, before, 'status must not start another model request')
  receive('stop')
  await until(() => sent.some(message => message.text?.startsWith('Stopped this turn')))
  assert.equal(aborts.length, 1)
  assert.ok(!sent.some(message => message.text === 'Late result.'))

  receive('a new request')
  await until(() => requests.length === before + 1 && sent.at(-1).text === 'The requested result.')
  assert.equal(requests.at(-1).path, requests[0].path)
  assert.equal(sent.filter(message => message.text === 'The requested result.').length, 3)
  const requestCount = requests.length
  receive('forget my preferences')
  await until(() => sent.at(-1).text === 'Cleared your reply preferences.')
  assert.equal(requests.length, requestCount, 'clearing a private preference needs no model request')
})
