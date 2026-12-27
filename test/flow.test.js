import { OWNER, FRIEND, STRANGER, fakeSocket, fakeHelmInstall, fakeBrain, textMsg, until, wait } from './helpers.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFile, mkdir } from 'node:fs/promises'
import sharp from 'sharp'

fakeHelmInstall()

// A fake yt-dlp: writes "Test Song.opus" where -o points, or fails like a
// private video when the link says so.
const fakeYtdlp = join(mkdtempSync(join(tmpdir(), 'sangi-ytdlp-')), 'yt-dlp')
writeFileSync(fakeYtdlp, `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
const a = process.argv.slice(2)
if (a.includes('-U')) process.exit(0)
const url = a.at(-1)
const proxy = a.includes('--proxy') ? a[a.indexOf('--proxy') + 1] : ''
const client = a.includes('--extractor-args') ? a[a.indexOf('--extractor-args') + 1] : ''
const fmt = a[a.indexOf('-f') + 1]
if (a[a.indexOf('--audio-format') + 1] !== 'best') { console.error('wrong audio format'); process.exit(1) }
if (!proxy && fmt !== 'bestaudio/best') { console.error('wrong audio format'); process.exit(1) }
if (/GEOBLOCKx/.test(url)) {
  if (!proxy.startsWith('socks5h://') || !/@127\\.0\\.0\\.1:9$/.test(proxy)) { console.error('ERROR: [youtube] GEOBLOCKx: The uploader has not made this video available in your country'); process.exit(1) }
  if (client !== 'youtube:player_client=web_embedded') { console.error('ERROR: [youtube] GEOBLOCKx: Sign in to confirm you’re not a bot'); process.exit(1) }
  if (fmt !== 'bestaudio/18/93/94/95/best') { console.error('wrong fallback format'); process.exit(1) }
}
if (/PRIVATEVIDx/.test(url)) { console.error('ERROR: [youtube] PRIVATEVIDx: Private video. Sign in if you have access'); process.exit(1) }
const out = a[a.indexOf('-o') + 1]
fs.writeFileSync(path.join(path.dirname(out), 'Test Song.opus'), 'fake audio')
`)
chmodSync(fakeYtdlp, 0o755)
process.env.YTDLP_BIN = fakeYtdlp
process.env.YTDLP_GEO_PROXY = 'socks5://127.0.0.1:9'
let plan = async () => ({ items: [['text', 'ok']] })
const isRoute = text => text.startsWith('[Sangi dispatcher]')
let route = ({ messages, tasks }) => ({
  jobs: [{ ids: messages.map(m => m.id), ...(tasks[0] ? { task: tasks[0].id } : { title: 'Weather' }) }],
})
const helm = fakeBrain((text, p) => {
  if (!isRoute(text)) return plan(text, p)
  const messages = Array.from(text.matchAll(/^(\d+)\. (.*)$/gm), ([, id, text]) => ({ id: Number(id), text }))
  const tasks = Array.from(text.matchAll(/^#(\d+) (.+)$/gm), ([, id, title]) => ({ id, title: title.replace(/ \(running\)$/, '') }))
  return { items: [['text', JSON.stringify(route({ messages, tasks }))]] }
})
const { HELM, TIMING } = await import('../src/config.js')
HELM.pollMs = 15
TIMING.forwardQuietMs = 600
TIMING.liveAfterMs = 60_000

const { setSocket } = await import('../src/wa/context.js')
const identity = await import('../src/wa/identity.js')
const stateStore = await import('../src/state.js')
const tools = await import('../src/tools.js')
const routines = await import('../src/routines.js')
const chat = await import('../src/chat.js')
const guestAccess = await import('../src/guest-access.js')
const guest = await import('../src/guest.js')

const sock = fakeSocket()
setSocket(sock)
identity.adoptSocketUser(sock.user)
await stateStore.load()

const dm = (n) => `${n}@s.whatsapp.net`
const textsTo = (jid) => sock.sent.filter((s) => s.jid === jid && s.text).map((s) => s.text)
const send = (m) => chat.onMessages({ type: 'notify', messages: [m] })
const reactions = id => sock.sent.filter(s => s.react?.key.id === id).map(s => s.react.text)
const routed = () => helm.calls.filter(c => c.method === 'session.deliver' && isRoute(c.p.data)).map(c => c.p.data)
const delivered = () => helm.calls.filter((c) => c.method === 'session.deliver' && !isRoute(c.p.data))

test('the owner gets the answer from the Helm chat, without the narration', async () => {
  plan = async () => ({ items: [['text', 'let me check'], ['command'], ['text', 'Lahore is 24C.']] })
  await send(textMsg({ from: OWNER, text: 'weather lahore?' }))
  await until(() => textsTo(dm(OWNER)).length === 1)
  assert.deepEqual(textsTo(dm(OWNER)), ['Lahore is 24C.'])
  assert.equal(routed()[0], '[Sangi dispatcher]\n1. weather lahore?')
  const start = helm.sessions[1]
  for (const { params } of helm.sessions) {
    assert.equal(params.model, 'gpt-6.1-terra')
    assert.equal(params.effort, 'high')
  }
  assert.equal(start.params.profileId, 'codex')
  assert.equal(start.params.cwd, process.env.ASSISTANT_DIR)
  assert.match(delivered()[0].p.data, /^\[WhatsApp from the owner · .+\]\nweather lahore\?\n\n\[Your memory notes \(MEMORY\.md\), for this whole chat\]\n/)
})

test('the same Helm chat is reused for the next message', async () => {
  plan = async () => ({ items: [['text', 'yes']] })
  await send(textMsg({ from: OWNER, text: 'and tomorrow?' }))
  await until(() => textsTo(dm(OWNER)).length === 2)
  assert.equal(routed()[1], '[Sangi dispatcher]\n1. and tomorrow?\n\nRecent tasks\n#1 Weather\n   Last reply: Lahore is 24C.')
  assert.equal(helm.sessions.length, 2)
  assert.equal(delivered().at(-1).p.id, 's2')
  assert.doesNotMatch(delivered().at(-1).p.data, /memory notes/)
  assert.equal(helm.sessions[0].archived, true, 'the chat is hidden from the sidebar but still used')
})

test('quick messages in a row go as one', async () => {
  const before = delivered().length
  plan = async () => ({ items: [['text', 'one answer']] })
  await send(textMsg({ from: OWNER, text: 'get assignments' }))
  await send(textMsg({ from: OWNER, text: 'only overdue' }))
  await until(() => textsTo(dm(OWNER)).includes('one answer'))
  assert.match(routed().at(-1), /^\[Sangi dispatcher\]\n1\. get assignments\n2\. only overdue\n/)
  assert.doesNotMatch(routed().at(-1), /Lahore is 24C/)
  assert.equal(delivered().length, before + 1)
  assert.match(delivered().at(-1).p.data, /get assignments\nonly overdue/)
})

test('anyone else gets nothing', async () => {
  const before = delivered().length
  await send(textMsg({ from: STRANGER, text: 'hello?' }))
  await send(textMsg({ from: OWNER, group: '120363000000000001@g.us', text: 'Sangi hi' }))
  await wait(1500)
  assert.equal(delivered().length, before)
  assert.deepEqual(textsTo(dm(STRANGER)), [])
})

test('an approved guest gets their own chat without reaching the owner brain', async () => {
  const oldFetch = globalThis.fetch
  const calls = []
  process.env.GROQ_API_KEY = 'test-key'
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) })
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'Guest reply.' } }] }) }
  }
  try {
    const before = delivered().length
    await send(textMsg({ from: FRIEND, text: 'hello there' }))
    assert.deepEqual(textsTo(dm(FRIEND)), ['Guest reply.'])
    assert.equal(delivered().length, before)
    assert.equal(calls.length, 1)
    assert.match(calls[0].body.messages[0].content, /no access to other people's data, devices/i)
    assert.equal(calls[0].body.messages.at(-1).content, 'hello there')
    await send(textMsg({ from: FRIEND, text: '!approval off' }))
    assert.equal(stateStore.state.settings.approveSends, true)
    assert.equal(delivered().length, before)
    await send(textMsg({ from: FRIEND, group: '120363000000000001@g.us', text: 'hello group' }))
    assert.equal(calls.length, 2)
  } finally {
    globalThis.fetch = oldFetch
    delete process.env.GROQ_API_KEY
  }
})

test('guest image requests use the vision model and do not retain image bytes in history', async () => {
  const oldFetch = globalThis.fetch
  let request
  process.env.GROQ_API_KEY = 'test-key'
  globalThis.fetch = async (url, options) => {
    request = JSON.parse(options.body)
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'The image says CODE 7284.' } }] }) }
  }
  try {
    const chat = guest._test.conversation(STRANGER)
    const sharp = (await import('sharp')).default
    const imagePath = join(mkdtempSync(join(tmpdir(), 'guest-image-')), 'sample.png')
    await sharp({ create: { width: 10, height: 10, channels: 3, background: '#abcdef' } }).png().toFile(imagePath)
    const image = await guest._test.imageData(imagePath)
    const reply = await guest._test.answer(chat, { number: STRANGER, chat: dm(STRANGER) }, 'What does it say?', [image])
    assert.match(reply, /7284/)
    assert.equal(request.model, 'qwen/qwen3.8-27b')
    assert.ok(request.messages.at(-1).content.some((x) => x.type === 'image_url' && x.image_url.url.startsWith('data:image/jpeg;base64,')))
    assert.ok(!JSON.stringify(chat.history).includes('base64,'))
  } finally { globalThis.fetch = oldFetch; delete process.env.GROQ_API_KEY }
})

test('guest access changes apply immediately and exclude strangers', async () => {
  await guestAccess.setGuestAccess(STRANGER, true)
  assert.equal(await guestAccess.isGuest({ number: STRANGER, isGroup: false }), true)
  assert.equal(await guestAccess.isGuest({ number: STRANGER, isGroup: true }), false)
  await guestAccess.setGuestAccess(STRANGER, false)
  assert.equal(await guestAccess.isGuest({ number: STRANGER, isGroup: false }), false)
})

test('guest can create and read a PDF but cannot read another chat’s files', async () => {
  const mine = guest._test.conversation(FRIEND)
  const other = guest._test.conversation(STRANGER)
  const result = await guest._test.executeTool(mine, { number: FRIEND, chat: dm(FRIEND) }, 'create_file', {
    filename: 'notes', format: 'pdf', content: 'The quick brown fox goes home.'
  })
  assert.equal(result.ok, true)
  assert.match((await guest._test.readOwnFile(mine, result.file.id)).text, /quick brown fox/)
  await assert.rejects(guest._test.readOwnFile(other, result.file.id), /not uploaded or created/)
  assert.ok(sock.sent.some((s) => s.jid === dm(FRIEND) && s.fileName === 'notes.pdf'))
})

test('a guest YouTube link sends its song to that guest', async () => {
  const before = delivered().length
  await send(textMsg({ from: FRIEND, text: 'https://youtu.be/TESTVIDEO01' }))
  assert.equal(delivered().length, before)
  assert.ok(sock.sent.some((s) => s.jid === dm(FRIEND) && s.fileName === 'Test Song.opus'))
})

test('status and stop work while the brain is busy', async () => {
  let release
  plan = async () => ({ items: [['text', 'late answer']], hang: (r) => { release = r } })
  await send(textMsg({ from: OWNER, text: 'do a long thing' }))
  await until(() => release)
  await send(textMsg({ from: OWNER, text: 'still working?' }))
  await until(() => textsTo(dm(OWNER)).some((t) => t.includes('#1 Weather')))
  await send(textMsg({ from: OWNER, text: 'stop' }))
  await until(() => textsTo(dm(OWNER)).includes('Stopped.'))
  assert.ok(helm.calls.some((c) => c.method === 'session.interrupt'))
  release()
  await wait(300)
  assert.ok(!textsTo(dm(OWNER)).includes('late answer'))
  assert.equal(sock.presence.at(-1).state, 'paused')
})

test('a Helm approval question reaches WhatsApp and "yes" answers it', async () => {
  plan = async () => ({
    pending: [{ requestId: 'r1', title: 'Run rm -rf build', options: [{ id: 'deny', role: 'deny' }, { id: 'allow', role: 'allow' }] }],
    items: [['command'], ['text', 'Cleaned the build folder.']],
  })
  await send(textMsg({ from: OWNER, text: 'clean the build' }))
  await until(() => textsTo(dm(OWNER)).some((t) => t.includes('Run rm -rf build')))
  assert.equal(sock.presence.at(-1).state, 'paused')
  const beforeYes = sock.presence.length
  await send(textMsg({ from: OWNER, text: 'yes' }))
  await until(() => textsTo(dm(OWNER)).includes('Cleaned the build folder.'))
  assert.ok(sock.presence.slice(beforeYes).some((p) => p.state === 'composing'))
  assert.equal(sock.presence.at(-1).state, 'paused')
  assert.deepEqual(helm.answered, { id: 's2', requestId: 'r1', decision: { option: 'allow' } })
})

test('the brain asks to message someone: nothing goes out before yes, and they can say stop', async () => {
  const target = '923111111111'
  plan = async () => {
    const out = await tools.run('send', { to: target, texts: ['one', 'two', 'three', 'four', 'five'] })
    assert.match(out, /Waiting for the owner's yes/)
    return { items: [['command'], ['text', 'Ready when you say yes.']] }
  }
  await send(textMsg({ from: OWNER, text: 'text 923111111111 five lines' }))
  await until(() => textsTo(dm(OWNER)).includes('Ready when you say yes.'))
  const owner = textsTo(dm(OWNER))
  assert.ok(owner.some(t => /Reply \*yes #\d+\* to go ahead/.test(t)))
  assert.deepEqual(textsTo(dm(target)), [])
  send(textMsg({ from: OWNER, text: 'yes' }))
  await until(() => textsTo(dm(target)).length >= 1)
  await send(textMsg({ from: target, text: 'STOPPP' }))
  await until(() => textsTo(dm(OWNER)).some((t) => /said stop/.test(t)), 15000)
  assert.ok(textsTo(dm(target)).filter((t) => t !== 'Okay, stopped.').length < 5)
})

test('a file to another person waits for approval and then reaches only that person', async () => {
  const target = '923222222222'
  const path = join(mkdtempSync(join(tmpdir(), 'sangi-send-file-')), 'song.mp3')
  await writeFile(path, 'sample audio')
  plan = async () => {
    const result = await tools.run('send-file', { to: target, path })
    assert.match(result, /Waiting for the owner's yes/)
    return { items: [['command'], ['text', 'Ready for approval.']] }
  }
  await send(textMsg({ from: OWNER, text: 'send this song to 923222222222' }))
  await until(() => textsTo(dm(OWNER)).some((text) => /Send song.mp3 .*to \+923222222222/.test(text)))
  assert.equal(sock.sent.some((item) => item.jid === dm(target) && item.fileName === 'song.mp3'), false)
  await send(textMsg({ from: OWNER, text: 'yes' }))
  await until(() => sock.sent.some((item) => item.jid === dm(target) && item.fileName === 'song.mp3'))
  assert.ok(textsTo(dm(OWNER)).some((text) => /Sent the file to \+923222222222/.test(text)))
})

test('agent-callable controls cannot weaken or approve sends; owner controls still work', async () => {
  const target = '923444444444'
  const path = join(mkdtempSync(join(tmpdir(), 'sangi-direct-file-')), 'track.mp3')
  await writeFile(path, 'sample audio')
  const waiting = await tools.run('send-file', { to: target, path })
  const id = waiting.match(/#(\d+)/)?.[1]
  assert.ok(id)
  assert.match(await tools.run('direct-sends', { enabled: true }), /Only the owner/)
  assert.match(await tools.run('confirm-file', { id }), /Only the owner/)
  assert.match(await tools.run('access', { action: 'add', number: STRANGER }), /Only the owner/)
  assert.equal(stateStore.state.settings.approveSends, true)
  assert.equal(await guestAccess.isGuest({ number: STRANGER, isGroup: false }), false)
  assert.equal(sock.sent.some((item) => item.jid === dm(target)), false)
  await send(textMsg({ from: OWNER, text: 'yes #' + id }))
  assert.ok(sock.sent.some((item) => item.jid === dm(target) && item.fileName === 'track.mp3'))
  await send(textMsg({ from: OWNER, text: 'yes #' + id }))
  assert.equal(sock.sent.filter((item) => item.jid === dm(target) && item.fileName === 'track.mp3').length, 1)
  await send(textMsg({ from: OWNER, text: '!approval off' }))
  assert.equal(stateStore.state.settings.approveSends, false)
  await send(textMsg({ from: OWNER, text: '!approval on' }))
  assert.equal(stateStore.state.settings.approveSends, true)
  await send(textMsg({ from: OWNER, text: '!access add ' + STRANGER }))
  assert.equal(await guestAccess.isGuest({ number: STRANGER, isGroup: false }), true)
  await send(textMsg({ from: OWNER, text: '!access remove ' + STRANGER }))
  assert.equal(await guestAccess.isGuest({ number: STRANGER, isGroup: false }), false)
})

test('bare approval is ambiguous; numbered reply selects precisely one', async () => {
  const a = '923555555555', b = '923666666666'
  const id = (await tools.run('send', { to: a, texts: ['first'] })).match(/#(\d+)/)[1]
  const other = (await tools.run('send', { to: b, texts: ['second'] })).match(/#(\d+)/)[1]
  await send(textMsg({ from: OWNER, text: 'yes' }))
  assert.deepEqual(textsTo(dm(a)), [])
  assert.deepEqual(textsTo(dm(b)), [])
  await send(textMsg({ from: OWNER, text: 'yes #' + id }))
  assert.deepEqual(textsTo(dm(a)), ['first'])
  assert.deepEqual(textsTo(dm(b)), [])
  await send(textMsg({ from: OWNER, text: 'no #' + other }))
  assert.deepEqual(textsTo(dm(b)), [])
})

test('a changed file is never sent under an old approval', async () => {
  const target = '923777777777'
  const path = join(mkdtempSync(join(tmpdir(), 'sangi-changed-file-')), 'draft.txt')
  await writeFile(path, 'approved version')
  const id = (await tools.run('send-file', { to: target, path })).match(/#(\d+)/)[1]
  await writeFile(path, 'different version')
  await send(textMsg({ from: OWNER, text: 'yes #' + id }))
  assert.equal(sock.sent.some((item) => item.jid === dm(target)), false)
  assert.ok(textsTo(dm(OWNER)).some((text) => /file changed since approval/.test(text)))
})

test('owner identity does not match a phone-number suffix', async () => {
  assert.equal(chat.isOwner({ isGroup: false, number: OWNER.slice(2) }), false)
  assert.equal(chat.isOwner({ isGroup: false, number: OWNER }), true)
  assert.equal(chat.isOwner({ isGroup: true, number: OWNER }), false)
})

test('owner command replay is rejected after state reload', async () => {
  const id = 'same-command-after-restart'
  await send(textMsg({ from: OWNER, text: '!approval off', id }))
  await send(textMsg({ from: OWNER, text: '!approval on' }))
  await stateStore.load()
  await send(textMsg({ from: OWNER, text: '!approval off', id }))
  assert.equal(stateStore.state.settings.approveSends, true)
})

test('reminders and scheduled tasks reach the owner', async () => {
  const out = await tools.run('schedule', { kind: 'reminder', when: '+1', text: 'drink water' })
  assert.match(out, /Scheduled #\d+/)
  plan = async (text) => {
    assert.match(text, /^\[Scheduled task #\d+/)
    return { items: [['command'], ['text', 'Gold is up 2% today.']] }
  }
  await tools.run('schedule', { kind: 'task', when: '+1', text: 'check gold price' })
  await wait(1100)
  await routines._test.tick(chat.runRoutine)
  await until(() => textsTo(dm(OWNER)).includes('Reminder: drink water') && textsTo(dm(OWNER)).includes('Gold is up 2% today.'))
  assert.match(await tools.run('routines', {}), /Nothing scheduled|#/)
})

test('a personal reminder survives a disconnect and goes out once on retry', async () => {
  const r = routines.create({ owner: OWNER, chat: dm(OWNER), kind: 'reminder', text: 'retry me', at: Date.now() })
  setSocket(null)
  try {
    await routines._test.tick(chat.runRoutine)
  } finally {
    setSocket(sock)
  }
  assert.equal(r.active, true)
  assert.ok(r.retryAt > Date.now())
  await routines._test.tick(chat.runRoutine)
  assert.equal(r.runs, 1)
  r.retryAt = Date.now()
  await routines._test.tick(chat.runRoutine)
  await routines._test.tick(chat.runRoutine)
  assert.equal(r.done, true)
  assert.equal(r.lastResult, 'sent')
  assert.equal(textsTo(dm(OWNER)).filter(t => t === 'Reminder: retry me').length, 1)
})

test('a quiet routine sends nothing', async () => {
  plan = async () => ({ items: [['text', 'NOTHING']] })
  const before = textsTo(dm(OWNER)).length
  await tools.run('schedule', { kind: 'task', when: '+1', text: 'tell me only if the site is down' })
  await wait(1100)
  await routines._test.tick(chat.runRoutine)
  await wait(300)
  // Only this routine matters: a message from an earlier test may still land now.
  const after = textsTo(dm(OWNER)).slice(before)
  assert.ok(!after.some((t) => /NOTHING|site is down|Scheduled item/.test(t)), JSON.stringify(after))
})

test('startup and !new leave only the current WhatsApp dispatcher visible', async () => {
  const { syncSidebar } = await import('../src/brain.js')
  await send(textMsg({ from: OWNER, text: '!show' }))
  const current = stateStore.state.brain.sessionId
  const old = { id: 'old', params: helm.sessions[0].params, archived: false }
  const unrelated = { id: 'other', params: { ...old.params, cwd: '/elsewhere' }, archived: false }
  helm.sessions.push(old, unrelated)
  const visible = () => helm.sessions.filter(s => !s.archived && s !== unrelated).map(s => s.id)
  await syncSidebar()
  assert.equal(unrelated.archived, false)
  assert.deepEqual(visible(), [current])
  const count = helm.sessions.length
  await send(textMsg({ from: OWNER, text: '!new' }))
  await until(() => textsTo(dm(OWNER)).some((t) => t.startsWith('Fresh start')))
  plan = async () => ({ items: [['text', 'hi again']] })
  await send(textMsg({ from: OWNER, text: 'hi' }))
  await until(() => textsTo(dm(OWNER)).includes('hi again'))
  assert.equal(helm.sessions.length, count + 2)
  assert.notEqual(stateStore.state.brain.sessionId, current)
  assert.deepEqual(visible(), [stateStore.state.brain.sessionId])
})

test('a failed turn says so plainly', async () => {
  plan = async () => ({ items: [], status: 'error', error: 'usage limit reached' })
  await send(textMsg({ from: OWNER, id: 'failed-job', text: 'anything' }))
  await until(() => textsTo(dm(OWNER)).some((t) => /out of quota/.test(t)))
  assert.deepEqual(reactions('failed-job'), ['👀', '⚠️'])
})

test('a YouTube link comes back as original audio, without the brain', async () => {
  const before = delivered().length
  await send(textMsg({ from: OWNER, id: 'song-request', text: 'https://youtu.be/dQw4w9WgXcQ?si=abc mp3' }))
  await until(() => sock.sent.some((s) => s.jid === dm(OWNER) && s.document))
  const doc = sock.sent.find((s) => s.jid === dm(OWNER) && s.document)
  assert.equal(doc.fileName, 'Test Song.opus')
  assert.equal(doc.mimetype, 'audio/ogg; codecs=opus')
  await until(() => reactions('song-request').includes('✅'))
  assert.deepEqual(reactions('song-request'), ['⏳', '✅'])
  assert.equal(delivered().length, before, 'the brain did not get the link')
})

test('a failed audio download says why', async () => {
  await send(textMsg({ from: OWNER, text: 'https://www.youtube.com/watch?v=PRIVATEVIDx' }))
  await until(() => textsTo(dm(OWNER)).some((t) => /^No audio: that video is private/.test(t)))
})

test('a video blocked in this country comes through the other proxy', async () => {
  const before = sock.sent.filter((s) => s.document).length
  await send(textMsg({ from: OWNER, text: 'https://youtu.be/GEOBLOCKx01' }))
  await until(() => sock.sent.filter((s) => s.document).length > before)
})

test('a dispatched song job sends audio directly without starting a worker', async () => {
  const beforeSent = sock.sent.filter((s) => s.document).length
  const beforeWorker = delivered().length
  const prevRoute = route
  route = () => ({ jobs: [{ ids: [1], song: 'https://youtu.be/dQw4w9WgXcQ' }] })
  try {
    await send(textMsg({ from: OWNER, id: 'song-job', text: 'send that song' }))
    await until(() => sock.sent.filter((s) => s.document).length > beforeSent)
    await until(() => reactions('song-job').includes('✅'))
    assert.equal(delivered().length, beforeWorker, 'no worker ran for the song')
  } finally {
    route = prevRoute
  }
})

test('a picture check keeps its pending request for the reply turn', async () => {
  const pic = join(mkdtempSync(join(tmpdir(), 'sangi-pic-')), 'puzzle.png')
  await writeFile(pic, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  const out = await tools.run('file', { path: pic, caption: 'Site picture check. What are the six characters?', after: 'Check assignment due dates' })
  assert.match(out, /Sent puzzle\.png/)
  const prevRoute = route
  route = () => ({ jobs: [{ ids: [1], title: 'Continue picture check' }] })
  plan = async () => ({ items: [['text', 'Assignment due Friday']] })
  try {
    await send(textMsg({ from: OWNER, id: 'pic-reply', text: 're3LjB' }))
    await until(() => textsTo(dm(OWNER)).includes('Assignment due Friday'))
    assert.match(routed().at(-1), /Pending picture check[\s\S]*Continue: Check assignment due dates/)
    assert.match(delivered().at(-1).p.data, /\[Pending request to continue after the picture check: Check assignment due dates\]/)
  } finally {
    route = prevRoute
  }
})

test('changed rules reach the worker once without appearing in the dispatcher chat', async () => {
  await mkdir(process.env.ASSISTANT_DIR, { recursive: true })
  await writeFile(join(process.env.ASSISTANT_DIR, 'AGENTS.md'), '# rules v2')
  plan = async () => ({ items: [['text', 'noted']] })
  await send(textMsg({ from: OWNER, text: 'one' }))
  await until(() => textsTo(dm(OWNER)).includes('noted'))
  assert.match(delivered().at(-1).p.data, /\[Your rules \(AGENTS\.md\) changed[^\n]*\]\n# rules v2$/)
  await send(textMsg({ from: OWNER, text: 'two' }))
  await until(() => textsTo(dm(OWNER)).filter((t) => t === 'noted').length === 2)
  assert.doesNotMatch(delivered().at(-1).p.data, /rules/, 'only once')
  for (const text of routed()) assert.doesNotMatch(text, /rules v2|AGENTS\.md|Route only|Your memory notes/)
})

test('separate orders start together, corrections steer one job, and a third finishes first', async () => {
  const fromOwner = text => send(textMsg({ from: OWNER, text, id: 'order-' + text }))
  const releases = {}
  route = ({ messages, tasks }) => {
    const name = messages[0].text
    if (name === 'use blue') return { jobs: [{ ids: [1], task: tasks.find(t => t.title === 'poster').id }] }
    return { jobs: messages.map(m => ({ ids: [m.id], title: m.text })) }
  }
  plan = async text => {
    const name = text.split('\n')[1]
    return { items: [['text', 'finished ' + name]], hang: name === 'weather' ? null : r => { releases[name] = r } }
  }
  await fromOwner('poster')
  await fromOwner('slides')
  await until(() => releases.poster && releases.slides)
  assert.deepEqual(reactions('order-poster'), ['👀'])
  assert.deepEqual(reactions('order-slides'), ['👀'])
  const [slides, poster] = stateStore.state.tasks
  assert.notEqual(slides.sessionId, poster.sessionId)
  await fromOwner('weather')
  await until(() => textsTo(dm(OWNER)).includes('finished weather'))
  assert.equal(sock.presence.at(-1).state, 'composing', 'a quick reply keeps typing for the other tasks')
  await fromOwner('use blue')
  await until(() => releases['use blue'])
  assert.equal(delivered().at(-1).p.id, poster.sessionId)
  assert.equal(delivered().at(-1).p.delivery, 'steer')
  await fromOwner('status')
  assert.match(textsTo(dm(OWNER)).at(-1), /poster.*\n.*slides/)
  await fromOwner('stop #' + slides.id)
  assert.equal(helm.calls.findLast(c => c.method === 'session.interrupt').p.id, slides.sessionId)
  for (const release of Object.values(releases)) release()
  await until(() => textsTo(dm(OWNER)).includes('finished use blue'))
  assert.equal(sock.presence.at(-1).state, 'paused')
  assert.ok(!textsTo(dm(OWNER)).includes('finished slides'))
  assert.ok(!textsTo(dm(OWNER)).includes('finished poster'))
  assert.deepEqual(reactions('order-weather'), ['👀', '✅'])
  assert.deepEqual(reactions('order-poster'), ['👀', '✅'])
  assert.deepEqual(reactions('order-use blue'), ['👍'])
  await until(() => reactions('order-slides').length === 2)
  assert.deepEqual(reactions('order-slides'), ['👀', ''])
})

test('clarification keeps a large forwarded bundle, including a picture, away from unrelated work', async () => {
  const path = join(process.env.ASSISTANT_DIR, 'quiz.jpg')
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'white' } }).png().toBuffer()
  await writeFile(path, png)
  const before = delivered().length
  let input
  route = data => {
    input = data.messages
    if (input[0].text.startsWith('[held,')) return { jobs: [{ ids: input.map(m => m.id), title: 'Quiz' }] }
    return { jobs: [{ ids: [11], title: 'Train' }], hold: input.slice(0, 10).map(m => m.id), reply: 'What do you need from these?' }
  }
  plan = async () => ({ items: [['text', 'sent to worker']] })
  for (let n = 1; n <= 10; n++) {
    const text = 'forward ' + n
    const files = n === 2 ? [{ path, mime: 'image/jpeg' }] : []
    const key = { remoteJid: dm(OWNER), id: 'bundle-' + n }
    chat.inbox.push('dispatch', { sender: OWNER, msg: { key, kind: files.length ? 'image' : 'text', forwarded: true, text }, body: Promise.resolve({ text, files }) })
  }
  await send(textMsg({ from: OWNER, text: 'train times?' }))
  await until(() => delivered().length > before)
  assert.equal(input[1].text, '[forwarded, image] forward 2')
  assert.equal(delivered().at(-1).p.attachments.length, 0)
  assert.doesNotMatch(delivered().at(-1).p.data, /forward 1/)
  assert.ok(textsTo(dm(OWNER)).includes('What do you need from these?'))
  assert.deepEqual(reactions('bundle-10'), ['❓'])
  await send(textMsg({ from: OWNER, id: 'quiz-request', text: 'prep sheet please' }))
  await until(() => textsTo(dm(OWNER)).filter(t => t === 'sent to worker').length === 2)
  const quiz = delivered().at(-1).p
  assert.deepEqual(quiz.attachments[0], {
    mime: 'image/png', filename: 'quiz.png', name: 'quiz.png', data: png.toString('base64'),
  })
  assert.match(quiz.data, /forward 1.*quiz.jpg.*forward 10.*prep sheet please/s)
  // The other order may show as background, never as part of this one.
  assert.doesNotMatch(quiz.data.split('[Recent WhatsApp chat')[0], /train times/)
  for (let n = 1; n < 10; n++) assert.deepEqual(reactions('bundle-' + n), [])
  assert.deepEqual(reactions('bundle-10'), ['❓', ''])
  assert.deepEqual(reactions('quiz-request'), ['👀', '✅'])
})

test('two concurrent permissions require a number and closing one leaves the other open', async () => {
  route = ({ messages }) => ({ jobs: messages.map(m => ({ ids: [m.id], title: m.text })) })
  plan = async text => {
    const name = text.split('\n')[1]
    return { pending: [{ requestId: name, title: 'Approve ' + name, options: [{ id: 'deny' }, { id: 'allow' }] }], items: [['text', 'closed ' + name]] }
  }
  const owner = text => send(textMsg({ from: OWNER, text }))
  await owner('red')
  await owner('green')
  const question = name => textsTo(dm(OWNER)).find(t => t.includes('Approve ' + name))
  await until(() => question('red') && question('green'))
  await owner('yes')
  assert.match(textsTo(dm(OWNER)).at(-1), /Which one/)
  await owner('yes ' + question('red').split(' ')[0])
  assert.equal(helm.answered.requestId, 'red')
  await until(() => textsTo(dm(OWNER)).includes('closed red'))
  await owner('no')
  assert.equal(helm.answered.requestId, 'green')
  assert.equal(helm.answered.decision.option, 'deny')
  await until(() => textsTo(dm(OWNER)).includes('closed green'))
})

test('a blank decision gets one retry without repeating the order or starting it twice', async () => {
  const before = delivered().length
  const requests = []
  route = ({ messages }) => {
    requests.push(messages)
    return requests.length === 1 ? undefined : { jobs: [{ ids: [1], title: 'Study guide' }] }
  }
  plan = async () => ({ items: [['text', 'guide complete']] })
  await send(textMsg({ from: OWNER, text: 'prepare a study guide' }))
  await until(() => textsTo(dm(OWNER)).includes('guide complete'))
  assert.deepEqual(requests.map(m => m.length), [1, 0])
  assert.equal(delivered().length, before + 1)
  assert.doesNotMatch(routed().at(-1), /prepare a study guide|AGENTS\.md/)
})

test('a missing casual reply gets one retry and keeps the job from starting twice', async () => {
  const before = delivered().length
  let attempts = 0
  route = () => ({
    jobs: [{ ids: [1], title: 'Review' }],
    say: [2],
    reply: ++attempts === 1 ? '' : 'Got it.',
  })
  plan = async () => ({ items: [['text', 'review complete']] })
  await send(textMsg({ from: OWNER, text: 'Review the notes' }))
  await send(textMsg({ from: OWNER, text: 'Thank you' }))
  await until(() => textsTo(dm(OWNER)).includes('review complete'))
  assert.ok(textsTo(dm(OWNER)).includes('Got it.'))
  assert.equal(attempts, 2)
  assert.equal(delivered().length, before + 1)
})

test('typing reaches the incoming WhatsApp chat immediately, on follow-up and throughout work', async t => {
  const jid = '888888888888888@lid'
  const original = TIMING.typingRefreshMs
  TIMING.typingRefreshMs = 40
  t.after(() => { TIMING.typingRefreshMs = original })
  const first = sock.presence.length
  let release
  plan = async () => ({ items: [['text', 'typing test done']], hang: r => { release = r } })
  route = ({ messages }) => ({ jobs: [{ ids: messages.map(m => m.id), title: 'Notes' }] })
  for (const text of ['prepare my notes', 'only chapter two']) {
    const msg = textMsg({ from: OWNER, text })
    msg.key.remoteJidAlt = msg.key.remoteJid
    msg.key.remoteJid = jid
    const before = sock.presence.length
    await send(msg)
    assert.equal(sock.read.at(-1).id, msg.key.id)
    assert.deepEqual(sock.presence[before], { state: 'composing', jid })
  }
  await until(() => release)
  const during = sock.presence.length
  await until(() => sock.presence.length >= during + 2)
  assert.ok(sock.presence.slice(first).every(p => p.state === 'composing' && p.jid === jid))
  release()
  await until(() => textsTo(dm(OWNER)).includes('typing test done'))
  assert.deepEqual(sock.presence.at(-1), { state: 'paused', jid })
  const target = sock.read.at(-1)
  assert.deepEqual(reactions(target.id), ['👀', '✅'])
  assert.ok(sock.sent.filter(m => m.react?.key.id === target.id).every(m => m.jid === jid))
  const end = sock.presence.length
  await wait(100)
  assert.equal(sock.presence.length, end)
})

test('casual reactions use the right message and ignore forwards and invalid emoji', async () => {
  const before = delivered().length
  route = () => ({ say: [1, 2, 3], reaction: '🔥', reply: 'Good news.' })
  await send(textMsg({ from: OWNER, id: 'first-line', text: 'hey' }))
  await send(textMsg({ from: OWNER, id: 'second-line', text: 'the grades came in' }))
  await send(textMsg({ from: OWNER, id: 'good-news', text: 'i passed' }))
  await until(() => textsTo(dm(OWNER)).includes('Good news.'))
  assert.deepEqual(reactions('first-line'), [])
  assert.deepEqual(reactions('second-line'), [])
  assert.deepEqual(reactions('good-news'), ['🔥'])
  route = () => ({ say: [1, 2], reaction: '👍', reply: 'Forward received.' })
  await send(textMsg({ from: OWNER, id: 'other', text: 'look at this' }))
  await send(textMsg({ from: OWNER, id: 'forwarded-thanks', text: 'thanks', quoted: { isForwarded: true } }))
  await until(() => textsTo(dm(OWNER)).includes('Forward received.'))
  assert.deepEqual(reactions('forwarded-thanks'), [])
  route = () => ({ say: [1], reaction: 'bogus', reply: 'Still here.' })
  await send(textMsg({ from: OWNER, id: 'invalid', text: 'you there?' }))
  await until(() => textsTo(dm(OWNER)).includes('Still here.'))
  assert.deepEqual(reactions('invalid'), [])
  route = () => ({ say: [1], reply: 'Any time.' })
  await send(textMsg({ from: OWNER, id: 'thanks', text: 'Thanks bro!' }))
  await until(() => textsTo(dm(OWNER)).includes('Any time.'))
  assert.deepEqual(reactions('thanks'), ['❤️'])
  assert.equal(delivered().length, before)
})

test('a slow or rejected reaction never blocks the reply or overwrites the final reaction', async t => {
  const original = sock.sendMessage
  t.after(() => { sock.sendMessage = original })
  let reject
  sock.sendMessage = async function (jid, content) {
    if (content.react?.text === '👀') return new Promise((resolve, fail) => { reject = fail })
    return original.call(this, jid, content)
  }
  route = () => ({ jobs: [{ ids: [1], title: 'Short answer' }] })
  plan = async () => ({ items: [['text', 'Delivered despite slow reaction']] })
  await send(textMsg({ from: OWNER, id: 'slow-reaction', text: 'check the result' }))
  await until(() => textsTo(dm(OWNER)).includes('Delivered despite slow reaction'))
  assert.deepEqual(reactions('slow-reaction'), [])
  reject(Error('offline'))
  await until(() => reactions('slow-reaction').includes('✅'))
})

test('restart recovers queued owner work but never replays an in-flight turn', async () => {
  const { serialize } = await import('node:v8')
  const { parse } = await import('../src/wa/incoming.js')
  const queued = parse(textMsg({ from: OWNER, text: 'queued before restart' }))
  const id = queued.chat + ':' + queued.id
  const interrupted = 'interrupted-record'
  stateStore.state.ownerInbox[id] = { status: 'queued', at: Date.now(), message: serialize(queued).toString('base64') }
  stateStore.state.ownerInbox[interrupted] = { status: 'running', at: Date.now(), message: serialize(queued).toString('base64') }
  await stateStore.save()
  await stateStore.load()
  const before = delivered().length
  plan = async () => ({ items: [['text', 'Recovered queued request.']] })
  await chat.recoverOwnerInbox([id, interrupted])
  await until(() => textsTo(dm(OWNER)).includes('Recovered queued request.'))
  await until(() => !stateStore.state.ownerInbox[id])
  assert.equal(delivered().length, before + 1)
  assert.ok(textsTo(dm(OWNER)).some((t) => /1 interrupted request/.test(t)))
  assert.equal(stateStore.state.ownerInbox[interrupted], undefined)
})
