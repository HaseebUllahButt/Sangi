import { OWNER, STRANGER, fakeSocket, fakeHelmInstall, fakeBrain, textMsg, until } from './helpers.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

fakeHelmInstall()
const asked = []
let route = () => ({ jobs: [{ ids: [1], title: 'Task' }] })
let answer = 'ok'
fakeBrain((text) => {
  asked.push(text)
  return { items: [['text', text.startsWith('[Sangi dispatcher]') ? JSON.stringify(route()) : answer]] }
})
const { HELM, DIRS } = await import('../src/config.js')
HELM.pollMs = 15
const { setSocket } = await import('../src/wa/context.js')
const store = await import('../src/state.js')
const { queueMedia } = await import('../src/wa/outbox.js')
const recent = await import('../src/recent.js')
const chat = await import('../src/chat.js')
const sock = fakeSocket()
setSocket(sock)
await store.load()
await mkdir(DIRS.assistant, { recursive: true })
await writeFile(join(DIRS.assistant, 'PRIVATE.md'), 'use the club account')

const owner = `${OWNER}@s.whatsapp.net`
const song = async (folder, info) => {
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'Once I Was.opus'), 'audio')
  await writeFile(join(folder, 'Once I Was.info.json'), JSON.stringify(info))
  return join(folder, 'Once I Was.opus')
}
const ask = async (text, extra = {}) => {
  const from = asked.length, before = sock.sent.length
  await chat.onMessages({ type: 'notify', messages: [textMsg({ from: OWNER, text, ...extra })] })
  await until(() => asked.length >= from + 2 && sock.sent.slice(before).some(m => m.text === answer), 3000)
  return { dispatcher: asked[from], worker: asked[from + 1] }
}

test('a new task knows the song that was just sent', async () => {
  const path = await song(join(DIRS.data, 'one'), { track: 'Once I Was', artist: 'Tim Buckley' })
  assert.equal((await queueMedia(owner, path, 'Once I Was.opus')).ok, true)
  answer = 'Five picks'
  const { dispatcher, worker } = await ask('insane song what else like this')
  assert.match(worker, /You: \[Sent the file Once I Was\.opus\]/)
  assert.match(dispatcher, /You: \[Sent the file Once I Was\.opus\]/)
  assert.match(worker, /private rules \(PRIVATE\.md\).*\nuse the club account/)
  assert.doesNotMatch(dispatcher, /club account/)
  // The order itself is not repeated as background.
  assert.equal(worker.match(/insane song/g).length, 1)
})

test('the next task sees the last question and answer, and only once per chat', async () => {
  answer = 'Sent both'
  const { dispatcher, worker } = await ask('send 1 and 3')
  assert.match(worker, /Owner: insane song what else like this\nYou: Five picks/)
  assert.match(dispatcher, /Last reply: Five picks/)
  assert.doesNotMatch(dispatcher, /Once I Was/)
})

test('a swipe reply to a file names the file', async () => {
  answer = 'Got it'
  const quoted = { stanzaId: 'x1', quotedMessage: { documentMessage: { fileName: 'Let Down.opus' } } }
  const { dispatcher, worker } = await ask('more like this', { quoted })
  assert.match(worker, /replying to .*Let Down\.opus/)
  assert.match(dispatcher, /Quoted.*Let Down\.opus/)
})

test('orders sent together stay out of each other, and forwards keep their text private', async () => {
  answer = 'Done'
  route = () => ({ jobs: [{ ids: [1], title: 'A' }, { ids: [2], title: 'B' }] })
  const from = asked.length
  const secret = textMsg({ from: OWNER, text: 'x' })
  secret.message = { extendedTextMessage: { text: 'forwarded gossip', contextInfo: { isForwarded: true } } }
  await chat.onMessages({ type: 'notify', messages: [secret, textMsg({ from: OWNER, text: 'lahore weather' })] })
  await until(() => asked.length >= from + 3, 8000)
  const [a, b] = asked.slice(from + 1, from + 3)
  const weather = a.includes('lahore weather') ? a : b
  const other = weather === a ? b : a
  assert.doesNotMatch(weather, /gossip/)
  assert.doesNotMatch(other, /lahore weather/)
  assert.ok(!JSON.stringify(store.state.recent).includes('gossip'))
  route = () => ({ jobs: [{ ids: [1], title: 'Task' }] })
})

test('delivered songs are listed for the owner only', async () => {
  const path = await song(join(DIRS.data, 'two'), { track: 'Once I Was', artist: 'Tim Buckley' })
  await queueMedia(`${STRANGER}@s.whatsapp.net`, path, 'Once I Was.opus')
  const list = await readFile(join(DIRS.assistant, 'songs.md'), 'utf8')
  assert.equal(list.match(/Tim Buckley - Once I Was/g).length, 1)
})

test('the recent chat stays short and never keeps login details', () => {
  recent.note('owner', 'my password is hunter2')
  for (let i = 0; i < 60; i++) recent.note('sangi', `line ${i}`)
  assert.equal(store.state.recent.length, 40)
  assert.equal(recent.lines().length, 14)
  recent.note('owner', 'bank password: hunter2')
  assert.ok(!JSON.stringify(store.state.recent).includes('hunter2'))
})
