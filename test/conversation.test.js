import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = await mkdtemp(join(tmpdir(), 'sangi-conversation-'))
process.env.CREDS_DIR = join(root, 'creds')
process.env.WORKSPACE_DIR = join(root, 'workspace')
process.env.BRAIN_MODEL = 'test/conversation'
process.env.BRAIN_FALLBACK_MODELS = 'test/fallback'
const turns = []
const metadata = []
let response = () => ({ info: { finish: 'stop' }, parts: [{ type: 'text', text: 'A direct answer.' }] })
let histories = new Map()
let id = 0
let abortWait = null
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const input = raw ? JSON.parse(raw) : {}
  const reply = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)) }
  if (req.url === '/mcp') return reply({})
  if (req.url === '/session') return reply({ id: `session-${++id}` })
  if (req.method === 'GET') return reply(histories.get(req.url) || [])
  if (req.url.endsWith('/abort')) { if (abortWait) await abortWait; metadata.push(req.url); histories.delete(req.url.replace('/abort', '/message')); return reply(true) }
  if (req.method !== 'POST') { metadata.push(req.method); return reply({}) }
  turns.push({ session: req.url, ...input })
  const value = await response(input, req, res)
  if (value) reply(value)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
process.env.OPENCODE_URL = `http://127.0.0.1:${server.address().port}`
after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
const { conversationTurn, outputDirectory } = await import('../src/conversation.js')
const { ask, abortTurn, textPart } = await import('../src/brain.js')
const turn = (chat, text) => conversationTurn(ask, chat, [textPart(text)], '923001234567', { backend: null })
const workerTurn = async (chat, text) => {
  const outputDir = outputDirectory(chat)
  await mkdir(outputDir, { recursive: true })
  return ask(chat, [textPart(text)], false, null, '923001234567', { backend: null, agent: 'worker', outputDir })
}

test('chat and action follow-ups use one session and one request each, without a router or worker', async () => {
  const start = turns.length
  await turn('same-chat', 'get my assignments')
  await turn('same-chat', 'only the overdue ones')
  const requests = turns.slice(start)
  assert.equal(requests.length, 2)
  assert.equal(requests[0].session, requests[1].session)
  assert.notEqual(requests[0].tools?.['*'], false)
  assert.match(requests[0].system, /background tool/)
  assert.equal(requests[0].agent, 'chat')
  const map = JSON.parse(await readFile(join(process.env.CREDS_DIR, 'wa-sessions.json')))
  assert.equal(Object.keys(map).filter(key => key.includes('::')).length, 0)
})

test('a final answer includes no narration and only its own fresh files', async () => {
  const own = outputDirectory('files-chat')
  const foreign = outputDirectory('another-chat')
  await mkdir(foreign, { recursive: true })
  await writeFile(join(foreign, 'private.pdf'), 'not yours')
  response = async () => {
    await writeFile(join(own, 'report.pdf'), 'your report')
    return { info: { finish: 'stop' }, parts: [
      textPart('Checking now.'), { type: 'tool', tool: 'bash' }, textPart('Two assignments are overdue.'),
    ] }
  }
  const out = await workerTurn('files-chat', 'get overdue assignments')
  assert.equal(out.text, 'Two assignments are overdue.')
  assert.deepEqual(out.files.map(file => file.path), [join(own, 'report.pdf')])
})

test('explicit attachment metadata is stripped from the answer', async () => {
  const file = join(root, 'existing.pdf')
  await writeFile(file, 'existing report')
  response = () => ({ info: { finish: 'stop' }, parts: [textPart(`Two overdue.\n<attachments>${JSON.stringify([file])}</attachments>`)] })
  const out = await workerTurn('attachment-chat', 'send the report')
  assert.equal(out.text, 'Two overdue.')
  assert.deepEqual(out.files.map(file => file.path), [file])
})

test('empty and tool-only responses fail without inventing success or replaying work', async () => {
  for (const parts of [[], [textPart('Working on it.'), { type: 'tool', tool: 'browser' }]]) {
    response = () => ({ info: { finish: 'stop' }, parts })
    const start = turns.length
    await assert.rejects(turn(`empty-${start}`, 'submit it'), error => error.kind === 'empty')
    assert.equal(turns.length, start + 1)
  }
})

test('a broken connection after accepting the request never replays an uncertain action', async () => {
  response = (input, req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"info":')
    setImmediate(() => res.destroy())
    return null
  }
  const start = turns.length
  await assert.rejects(turn('uncertain-action', 'send the message'), error => error.kind === 'partial')
  assert.equal(turns.length, start + 1)
})

test('a tool in an earlier assistant step prevents fallback after a later provider failure', async () => {
  response = (input, req) => {
    histories.set(req.url, [{ info: { role: 'assistant', time: { created: Date.now() } },
      parts: [{ type: 'tool', tool: 'browser', state: { status: 'completed' } }] }])
    return { info: { error: { data: { statusCode: 402, message: 'Payment required' } } }, parts: [] }
  }
  const start = turns.length
  await assert.rejects(turn('earlier-tool', 'submit my assignment'), error => error.kind === 'partial')
  assert.equal(turns.length, start + 1)
})

test('a stale generation is aborted without deleting or remapping conversation history', async () => {
  response = () => ({ info: { finish: 'stop' }, parts: [textPart('Still here.')] })
  await turn('stale-chat', 'first message')
  const session = turns.at(-1).session
  histories.set(session, [{ info: { role: 'assistant', time: { created: Date.now() - 600_000 } } }])
  await turn('stale-chat', 'continue')
  assert.equal(turns.at(-1).session, session)
  assert.ok(metadata.includes(session.replace('/message', '/abort')))
  assert.ok(!metadata.includes('DELETE'))
})

test('concurrent requests serialize in the same chat while another chat can answer', async () => {
  let release, markStarted
  const held = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { markStarted = resolve })
  response = async input => {
    if (input.parts.some(part => part.text === 'hold this turn')) {
      markStarted()
      await held
    }
    return { info: { finish: 'stop' }, parts: [textPart('Answered.')] }
  }
  const start = turns.length
  const first = turn('concurrent-chat', 'hold this turn')
  try {
    await started
    const second = turn('concurrent-chat', 'follow-up')
    await turn('independent-chat', 'hello')
    assert.equal(turns.length, start + 2, 'same-chat follow-up must not run yet')
    release()
    await Promise.all([first, second])
    assert.equal(turns.length, start + 3)
    assert.equal(turns[start].session, turns[start + 2].session)
  } finally { release(); await first }
})


test('cancellation aborts the server, keeps history, and holds new turns until the abort is acknowledged', async () => {
  let started, releaseWork, releaseAbort
  const ready = new Promise(resolve => { started = resolve })
  const held = new Promise(resolve => { releaseWork = resolve })
  abortWait = new Promise(resolve => { releaseAbort = resolve })
  response = async input => {
    if (input.parts.some(part => part.text === 'long action')) {
      started()
      await held
    }
    return { info: { finish: 'stop' }, parts: [textPart('Finished.')] }
  }
  const first = turn('cancel-chat', 'long action')
  const cancelled = assert.rejects(first, error => error.kind === 'cancelled')
  try {
    await ready
    assert.equal(await abortTurn('cancel-chat', 'another-requester'), false)
    const stopping = abortTurn('cancel-chat', '923001234567')
    const before = turns.length
    const next = turn('cancel-chat', 'new request')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(turns.length, before, 'new requests must wait until the remote abort finishes')
    releaseAbort()
    await stopping
    await cancelled
    assert.equal((await next).text, 'Finished.')
    assert.ok(metadata.some(path => path.endsWith('/abort')))
    assert.ok(!metadata.includes('DELETE'))
  } finally {
    releaseAbort()
    releaseWork()
    abortWait = null
    await cancelled
  }
})
