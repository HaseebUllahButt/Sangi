import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelPayload, modelsForParts, classifyFailure, legacyRouterPermissions } from '../src/model-policy.js'

process.env.CREDS_DIR = await mkdtemp(join(tmpdir(), 'sangi-fallback-test-'))
const attempts = []
let deletions = 0
let creations = 0
let missingSessionPath = ''
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const input = raw ? JSON.parse(raw) : {}
  const reply = (data, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(data))
  }
  if (req.url === '/session') return reply({ id: `session-${++creations}` })
  if (req.method === 'DELETE') { deletions++; return reply({}) }
  if (req.url === '/mcp') return reply({})
  if (req.method === 'GET') return req.url === missingSessionPath ? reply({ message: 'Session not found' }, 404) : reply([])
  attempts.push({ session: req.url, ...input })
  const model = input.model.modelID
  if (model === 'http-402') return reply({ message: 'Payment required' }, 402)
  if (model === 'body-402' || model === 'partial-402') return reply({
    info: { error: { name: 'APIError', data: { statusCode: 402, message: 'Payment required' } } },
    parts: model === 'partial-402' ? [{ type: 'tool', tool: 'bash', state: { status: 'completed' } }] : [],
  })
  if (model === 'expired') return reply({ info: { error: { name: 'UnknownError', data: { message: 'Token refresh failed: 401' } } } })
  if (model === 'bad-request') return reply({ message: 'Invalid request' }, 400)
  return reply({ info: { finish: 'stop' }, parts: [{ type: 'text', text: 'working' }] })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
process.env.OPENCODE_URL = `http://127.0.0.1:${server.address().port}`
after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
const { ask, textPart } = await import('../src/brain.js')
const request = (id, models) => ask(id, [textPart('hello')], false, models, '', { chatOnly: true, backend: null })

test('provider model IDs preserve nested slashes and use provider-specific options', () => {
  assert.deepEqual(modelPayload('groq/openai/gpt-oss-120b', { chatOnly: true, backend: null }), {
    providerID: 'groq', modelID: 'openai/gpt-oss-120b',
  })
  assert.equal(modelPayload('openai/gpt-5.6-luna', { chatOnly: true, backend: null }).options.reasoningEffort, 'low')
  assert.equal(modelPayload('big-pickle').providerID, 'opencode')
})

test('images use a vision-capable route and text respects the requested ladder', () => {
  assert.deepEqual(modelsForParts([{ type: 'file', mime: 'image/png', url: 'file:///tmp/test.png' }]), ['opencode/fledge-alpha-free', 'opencode/mimo-v2.6-flash-free'])
  assert.deepEqual(modelsForParts([textPart('hi')], ['test/one', 'test/one', 'test/two']), ['test/one', 'test/two'])
})

test('billing and login errors are provider failures, not broken sessions', () => {
  for (const code of [401, 402, 403]) assert.equal(classifyFailure(code, ''), 'provider')
  assert.equal(classifyFailure(0, 'Token refresh failed: 401'), 'provider')
  assert.equal(classifyFailure(404, 'The model does not exist'), 'provider')
  assert.equal(classifyFailure(429, 'input token limit per minute'), 'ratelimit')
})

test('only our old router denial is removed; explicit session restrictions are preserved', () => {
  const session = { permission: [{ permission: '*', pattern: '*', action: 'deny' }] }
  assert.equal(legacyRouterPermissions(session, []), null)
  const history = [{ info: { role: 'user', tools: { '*': false },
    system: 'You are the conversational front desk for this WhatsApp chat.' } }]
  assert.deepEqual(legacyRouterPermissions(session, history), [])
  assert.equal(legacyRouterPermissions({ permission: [...session.permission,
    { permission: 'bash', pattern: '*', action: 'deny' }] }, history), null)
})

test('HTTP 402 and HTTP 200 with embedded 402 both fall back in the same session', async () => {
  const start = attempts.length
  const out = await request('billing', ['test/http-402', 'test/body-402', 'groq/openai/gpt-oss-120b'])
  assert.equal(out.text, 'working')
  const calls = attempts.slice(start)
  assert.deepEqual(calls.map(c => c.model.modelID), ['http-402', 'body-402', 'openai/gpt-oss-120b'])
  assert.equal(new Set(calls.map(c => c.session)).size, 1)
  for (const call of calls) assert.notEqual(call.tools?.['*'], false)
  assert.equal(deletions, 0)
})

test('all providers failing preserves history for the next successful request', async () => {
  const start = attempts.length
  await assert.rejects(request('exhausted', ['test/expired', 'test/body-402']), error => error.kind === 'provider')
  const out = await request('exhausted', ['test/working'])
  assert.equal(out.text, 'working')
  assert.equal(new Set(attempts.slice(start).map(c => c.session)).size, 1)
  assert.equal(deletions, 0)
})

test('a turn that already executed a tool is not replayed on the fallback', async () => {
  const start = attempts.length
  await assert.rejects(request('partial', ['test/partial-402', 'test/working']), error => error.kind === 'partial')
  assert.equal(attempts.length - start, 1)
  assert.equal(deletions, 0)
})

test('an invalid request fails once without deleting conversation history', async () => {
  const start = attempts.length
  await assert.rejects(request('invalid', ['test/bad-request', 'test/working']), error => error.kind === 'fatal')
  assert.equal(attempts.length - start, 1)
  assert.equal(deletions, 0)
})

test('a confirmed missing server session is re-linked instead of failing forever', async () => {
  await request('disappeared', ['test/working'])
  missingSessionPath = attempts.at(-1).session
  const out = await request('disappeared', ['test/working'])
  assert.equal(out.text, 'working')
  assert.notEqual(attempts.at(-1).session, missingSessionPath)
  assert.equal(deletions, 1)
})
