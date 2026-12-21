import { OWNER, FRIEND, STRANGER, fakeSocket, fakeHelmInstall, fakeBrain, textMsg, until, wait } from './helpers.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFile, mkdir } from 'node:fs/promises'

fakeHelmInstall()

// A fake yt-dlp: writes "Test Song.opus" where -o points, or fails like a
// private video when the link says so.
const fakeYtdlp = join(mkdtempSync(join(tmpdir(), 'sangi-ytdlp-')), 'yt-dlp')
writeFileSync(fakeYtdlp, `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
const a = process.argv.slice(2)
if (a.includes('-U')) process.exit(0)
if (a[a.indexOf('--audio-format') + 1] !== 'best' || a[a.indexOf('-f') + 1] !== 'bestaudio/best') { console.error('wrong audio format'); process.exit(1) }
const url = a.at(-1)
const proxy = a.includes('--proxy') ? a[a.indexOf('--proxy') + 1] : ''
if (/GEOBLOCKx/.test(url) && !/@127\.0\.0\.1:9$/.test(proxy)) { console.error('ERROR: [youtube] GEOBLOCKx: The uploader has not made this video available in your country'); process.exit(1) }
if (/PRIVATEVIDx/.test(url)) { console.error('ERROR: [youtube] PRIVATEVIDx: Private video. Sign in if you have access'); process.exit(1) }
const out = a[a.indexOf('-o') + 1]
fs.writeFileSync(path.join(path.dirname(out), 'Test Song.opus'), 'fake audio')
`)
chmodSync(fakeYtdlp, 0o755)
process.env.YTDLP_BIN = fakeYtdlp
process.env.YTDLP_GEO_PROXY = 'socks5://127.0.0.1:9'
let plan = async () => ({ items: [['text', 'ok']] })
const helm = fakeBrain((text, p) => plan(text, p))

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
const delivered = () => helm.calls.filter((c) => c.method === 'session.deliver')

test('the owner gets the answer from the Helm chat, without the narration', async () => {
  plan = async () => ({ items: [['text', 'let me check'], ['command'], ['text', 'Lahore is 24C.']] })
  await send(textMsg({ from: OWNER, text: 'weather lahore?' }))
  await until(() => textsTo(dm(OWNER)).length === 1)
  assert.deepEqual(textsTo(dm(OWNER)), ['Lahore is 24C.'])
  const start = helm.sessions[0]
  assert.equal(start.params.profileId, 'codex')
  assert.equal(start.params.cwd, process.env.ASSISTANT_DIR)
  assert.match(delivered()[0].p.data, /^\[WhatsApp from the owner · .+\]\nweather lahore\?\n\n\[Your memory notes \(MEMORY\.md\), for this whole chat\]\n/)
})

test('the same Helm chat is reused for the next message', async () => {
  plan = async () => ({ items: [['text', 'yes']] })
  await send(textMsg({ from: OWNER, text: 'and tomorrow?' }))
  await until(() => textsTo(dm(OWNER)).length === 2)
  assert.equal(helm.sessions.length, 1)
  assert.equal(delivered().at(-1).p.id, 's1')
  assert.doesNotMatch(delivered().at(-1).p.data, /memory notes/)
  assert.equal(helm.sessions[0].archived, true, 'the chat is hidden from the sidebar but still used')
})

test('quick messages in a row go as one', async () => {
  const before = delivered().length
  plan = async () => ({ items: [['text', 'one answer']] })
  await send(textMsg({ from: OWNER, text: 'get assignments' }))
  await send(textMsg({ from: OWNER, text: 'only overdue' }))
  await until(() => textsTo(dm(OWNER)).includes('one answer'))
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
  await until(() => textsTo(dm(OWNER)).some((t) => t.startsWith('Working on it')))
  await send(textMsg({ from: OWNER, text: 'stop' }))
  await until(() => textsTo(dm(OWNER)).includes('Stopped.'))
  assert.ok(helm.calls.some((c) => c.method === 'session.interrupt'))
  release()
  await wait(300)
  assert.ok(!textsTo(dm(OWNER)).includes('late answer'))
})

test('a Helm approval question reaches WhatsApp and "yes" answers it', async () => {
  plan = async () => ({
    pending: [{ requestId: 'r1', title: 'Run rm -rf build', options: [{ id: 'deny', role: 'deny' }, { id: 'allow', role: 'allow' }] }],
    items: [['command'], ['text', 'Cleaned the build folder.']],
  })
  await send(textMsg({ from: OWNER, text: 'clean the build' }))
  await until(() => textsTo(dm(OWNER)).some((t) => t.includes('Run rm -rf build')))
  await send(textMsg({ from: OWNER, text: 'yes' }))
  await until(() => textsTo(dm(OWNER)).includes('Cleaned the build folder.'))
  assert.deepEqual(helm.answered, { id: 's1', requestId: 'r1', decision: { option: 'allow' } })
})

test('the brain asks to message someone: nothing goes out before yes, and they can say stop', async () => {
  const target = '923111111111'
  plan = async () => {
    const out = await tools.run('send', { to: target, texts: ['one', 'two', 'three', 'four', 'five'] })
    assert.match(out, /Waiting for the owner's yes/)
    return { items: [['command'], ['text', 'Ready when you say yes.']] }
  }
  await send(textMsg({ from: OWNER, text: 'text 923111111111 five lines' }))
  await until(() => textsTo(dm(OWNER)).some((t) => /Reply \*yes #\d+\* to go ahead/.test(t)))
  const owner = textsTo(dm(OWNER))
  assert.ok(owner.indexOf('Ready when you say yes.') < owner.findIndex((t) => /Reply \*yes #\d+\* to go ahead/.test(t)), 'answer first, question last')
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

test('!new starts a fresh Helm chat', async () => {
  await send(textMsg({ from: OWNER, text: '!new' }))
  await until(() => textsTo(dm(OWNER)).some((t) => t.startsWith('Fresh start')))
  plan = async () => ({ items: [['text', 'hi again']] })
  await send(textMsg({ from: OWNER, text: 'hi' }))
  await until(() => textsTo(dm(OWNER)).includes('hi again'))
  assert.equal(helm.sessions.length, 2)
})

test('a failed turn says so plainly', async () => {
  plan = async () => ({ items: [], status: 'error', error: 'usage limit reached' })
  await send(textMsg({ from: OWNER, text: 'anything' }))
  await until(() => textsTo(dm(OWNER)).some((t) => /out of quota/.test(t)))
})

test('a YouTube link comes back as original audio, without the brain', async () => {
  const before = delivered().length
  await send(textMsg({ from: OWNER, text: 'https://youtu.be/dQw4w9WgXcQ?si=abc mp3' }))
  await until(() => sock.sent.some((s) => s.jid === dm(OWNER) && s.document))
  const doc = sock.sent.find((s) => s.jid === dm(OWNER) && s.document)
  assert.equal(doc.fileName, 'Test Song.opus')
  assert.equal(doc.mimetype, 'audio/ogg; codecs=opus')
  await until(() => sock.sent.some((s) => s.react?.text === '✅'))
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

test('changed rules reach a chat that is already running', async () => {
  await mkdir(process.env.ASSISTANT_DIR, { recursive: true })
  await writeFile(join(process.env.ASSISTANT_DIR, 'AGENTS.md'), '# rules v2')
  plan = async () => ({ items: [['text', 'noted']] })
  await send(textMsg({ from: OWNER, text: 'one' }))
  await until(() => textsTo(dm(OWNER)).includes('noted'))
  assert.match(delivered().at(-1).p.data, /\[Your rules \(AGENTS\.md\) changed[^\n]*\]\n# rules v2$/)
  await send(textMsg({ from: OWNER, text: 'two' }))
  await until(() => textsTo(dm(OWNER)).filter((t) => t === 'noted').length === 2)
  assert.doesNotMatch(delivered().at(-1).p.data, /rules/, 'only once')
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
