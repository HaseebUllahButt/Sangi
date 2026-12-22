import { OWNER, fakeSocket, fakeHelmInstall, fakeBrain, textMsg, until, wait } from './helpers.js'
import test from 'node:test'
import assert from 'node:assert/strict'

fakeHelmInstall()
let asked = []
let busy = () => false
fakeBrain(text => {
  asked.push(text)
  if (busy(text)) return { refuse: true }
  return { items: [['text', text.startsWith('[Sangi dispatcher]') ? '{"jobs":[{"ids":[1],"title":"Song"}]}' : 'Sent it']] }
})
const { HELM, REFUSED_WAITS_MS } = await import('../src/config.js')
HELM.pollMs = 15
REFUSED_WAITS_MS.fill(40)
const { setSocket } = await import('../src/wa/context.js')
const store = await import('../src/state.js')
const brain = await import('../src/brain.js')
const chat = await import('../src/chat.js')
const sock = fakeSocket()
setSocket(sock)
await store.load()
const isRoute = t => t.startsWith('[Sangi dispatcher]')
const order = async text => {
  asked = []
  sock.sent.length = 0
  await chat.onMessages({ type: 'notify', messages: [textMsg({ from: OWNER, text })] })
}
const texts = () => sock.sent.map(m => m.text).filter(Boolean)

test('a busy AI service delays an order but does not lose it', async () => {
  let routes = 0, works = 0
  busy = t => isRoute(t) ? ++routes <= 2 : ++works <= 2
  await order('song to the siren send me')
  await until(() => texts().includes('Sent it'))
  assert.deepEqual(texts(), ['Sent it'])
  assert.equal(routes, 3)
  assert.equal(works, 3)
  // Each try carries the same text, with the memory notes of the first one.
  assert.equal(new Set(asked.filter(t => !isRoute(t))).size, 1)
})

test('a service that stays busy gives one plain message', async () => {
  busy = () => true
  await order('another one')
  await until(() => texts().length)
  await wait(150)
  assert.equal(asked.length, REFUSED_WAITS_MS.length + 1)
  assert.deepEqual(texts(), ['The AI service is too busy. I tried for over a minute. Please send that again in a bit.'])
})

test('a correction takes a refused order along', async () => {
  asked = []
  let n = 0
  busy = () => ++n === 1
  const talk = brain.conversation({ title: 'x', primed: true }, new AbortController().signal, () => {})
  await talk.send('send the song')
  await wait(60)
  await talk.send('the live one')
  assert.equal((await talk.result()).text, 'Sent it')
  assert.match(asked.at(-1), /send the song[\s\S]*the live one/)
  talk.close()
})
