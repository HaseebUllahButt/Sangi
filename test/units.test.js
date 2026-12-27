import './helpers.js'
import { FRIEND, wait, textMsg } from './helpers.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseWhen, nextRun, validRepeat } from '../src/time.js'
import { createInbox } from '../src/inbox.js'
import { answerOf } from '../src/helm.js'
import { STOP_WORDS } from '../src/outgoing.js'
import { failureText } from '../src/chat.js'
import { parse, addressesBot } from '../src/wa/incoming.js'
import * as identity from '../src/wa/identity.js'
import { audioRequest, pickSong } from '../src/youtube.js'

test('local times are read in the owner time zone', () => {
  // 17:00 in Karachi is 12:00 UTC.
  assert.equal(new Date(parseWhen('2026-11-08T17:00')).toISOString(), '2026-11-08T12:00:00.000Z')
  const now = Date.now()
  assert.equal(parseWhen('+600', now), now + 600_000)
  assert.equal(new Date(parseWhen('2026-11-08T17:00:00Z')).toISOString(), '2026-11-08T17:00:00.000Z')
  assert.throws(() => parseWhen('tomorrowish'))
})

test('repeat rules move to the right next time', () => {
  const fri = parseWhen('2026-11-06T09:00') // a Friday
  assert.equal(new Date(nextRun(fri, 'daily')).toISOString(), new Date(parseWhen('2026-11-07T09:00')).toISOString())
  assert.equal(new Date(nextRun(fri, 'weekdays')).toISOString(), new Date(parseWhen('2026-11-09T09:00')).toISOString())
  assert.equal(new Date(nextRun(parseWhen('2026-01-31T09:00'), 'monthly')).toISOString(), new Date(parseWhen('2026-02-28T09:00')).toISOString())
  assert.equal(nextRun(fri, 'every 5 minutes') - fri, 15 * 60_000, 'at least 15 minutes apart')
  assert.equal(validRepeat(undefined), null)
  assert.throws(() => validRepeat('every second'))
})

test('only text after the last tool step is the answer', () => {
  const turn = (items) => ({ items: items.map(([kind, text]) => ({ kind, text: text || '' })) })
  assert.equal(answerOf(turn([['text', 'checking now'], ['command'], ['text', 'It is 31C.']])), 'It is 31C.')
  assert.equal(answerOf(turn([['thinking', 'hmm'], ['text', 'Hi.']])), 'Hi.')
  assert.equal(answerOf(turn([['text', 'on it'], ['command']])), '')
  assert.equal(answerOf(undefined), '')
})

test('stop words', () => {
  for (const t of ['stop', 'STOPPP', 'bas karo', 'rehne do', 'never mind', '!stop', 'stop now']) assert.ok(STOP_WORDS.test(t), t)
  for (const t of ['stop the music in my playlist', 'how do I stop smoking']) assert.ok(!STOP_WORDS.test(t), t)
})

test('error lines are plain', () => {
  assert.match(failureText(new Error('usage limit reached')), /quota/)
  assert.match(failureText(new Error('account "codex" is not signed in')), /not working/)
  assert.match(failureText(new Error('VM is unreachable')), /cannot reach Helm/)
})

test('inbox joins a burst from one person into one request', async () => {
  const runs = []
  const inbox = createInbox({ run: async (key, batch) => { runs.push(batch.map((b) => b.text)) }, cancel: async () => {} })
  inbox.push('k', { sender: 'a', text: 'get assignments' })
  inbox.push('k', { sender: 'a', text: 'only overdue' })
  inbox.push('k', { sender: 'b', text: 'hi' })
  await wait(1600)
  assert.deepEqual(runs, [['get assignments', 'only overdue'], ['hi']])
})

test('stop cancels only the sender, others keep going', async () => {
  let release
  const runs = []
  const cancelled = []
  const inbox = createInbox({
    run: async (key, batch, signal) => {
      runs.push(batch[0].text)
      if (batch[0].text === 'slow') await new Promise((r) => { release = r; signal.addEventListener('abort', r) })
    },
    cancel: async (key) => { cancelled.push(key) },
  })
  inbox.push('g', { sender: 'a', text: 'slow', alone: true })
  await wait(50)
  inbox.push('g', { sender: 'b', text: 'b-task' })
  assert.equal(inbox.status('g', 'a').busy, true)
  assert.equal(inbox.status('g', 'a').mine, true)
  const other = await inbox.stop('g', 'b')
  assert.equal(other.stopped, false, 'b cannot stop a')
  assert.equal(other.dropped, 1)
  inbox.push('g', { sender: 'b', text: 'b-again' })
  const mine = await inbox.stop('g', 'a')
  assert.equal(mine.stopped, true)
  await wait(1600)
  assert.deepEqual(runs, ['slow', 'b-again'])
  assert.deepEqual(cancelled, ['g'])
  release?.()
})

test('group messages need a mention, a reply, or the bot name', () => {
  identity.adoptSocketUser({ id: '923000000000:5@s.whatsapp.net' })
  const group = '120363000000000000@g.us'
  const plain = parse({ key: { remoteJid: group, participant: `${FRIEND}@s.whatsapp.net`, id: '1' }, message: { conversation: 'lunch?' }, messageTimestamp: 1 })
  assert.equal(addressesBot(plain, 'Sangi'), false)
  const named = parse({ key: { remoteJid: group, participant: `${FRIEND}@s.whatsapp.net`, id: '2' }, message: { conversation: 'Sangi what is 2+2' }, messageTimestamp: 1 })
  assert.equal(addressesBot(named, 'Sangi'), true)
  const tagged = parse({ key: { remoteJid: group, participant: `${FRIEND}@s.whatsapp.net`, id: '3' }, message: { extendedTextMessage: { text: '@923000000000 hi', contextInfo: { mentionedJid: ['923000000000@s.whatsapp.net'] } } }, messageTimestamp: 1 })
  assert.equal(addressesBot(tagged, 'Sangi'), true)
  assert.equal(tagged.number, FRIEND)
  const dm = parse({ key: { remoteJid: `${FRIEND}@s.whatsapp.net`, id: '4' }, message: { conversation: 'yo' }, messageTimestamp: 1 })
  assert.equal(addressesBot(dm, 'Sangi'), true)
  assert.equal(parse({ key: { remoteJid: group, id: '5' }, message: { reactionMessage: {} } }), null)
  assert.equal(parse({ key: { remoteJid: `${FRIEND}@s.whatsapp.net`, id: '6' }, message: { secretEncryptedMessage: {} } }), null)
})

test('only a bare YouTube link (plus words like mp3) is an MP3 request', () => {
  assert.equal(audioRequest('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  assert.equal(audioRequest('  https://youtu.be/dQw4w9WgXcQ?si=x  '), 'https://youtu.be/dQw4w9WgXcQ?si=x')
  assert.equal(audioRequest('mp3 please https://youtube.com/shorts/abcdefghijk'), 'https://youtube.com/shorts/abcdefghijk')
  assert.equal(audioRequest('https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD send audio'), 'https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD')
  assert.equal(audioRequest('summarize this https://youtu.be/dQw4w9WgXcQ'), null)
  assert.equal(audioRequest('https://example.com/watch?v=dQw4w9WgXcQ'), null)
  assert.equal(audioRequest('hello'), null)
})

test('pickSong prefers official and Topic uploads over lyric reuploads', () => {
  const lane = pickSong([
    { title: 'Departure Lane - Talha Anjum & Umair | Lyrics', channel: 'ta editor', url: 'https://www.youtube.com/watch?v=08JfwsySUuo' },
    { title: 'Departure Lane', channel: 'Talha Anjum', url: 'https://www.youtube.com/watch?v=UG6ziVK5ykY' },
  ], 'Talha Anjum Departure Lane')
  assert.equal(lane.url, 'https://www.youtube.com/watch?v=UG6ziVK5ykY')

  const strokes = pickSong([
    { title: 'The Strokes - You Only Live Once (Official HD Video)', channel: 'The Strokes', url: 'https://www.youtube.com/watch?v=pT68FS3YbQ4' },
    { title: "The Strokes - I'll try anything once - Lyrics", channel: 'Forgetthenight', url: 'https://www.youtube.com/watch?v=zxZ-ChZjgXo' },
    { title: `The Strokes - I'll Try Anything Once ("You Only Live Once" demo)`, channel: 'The Strokes', url: 'https://www.youtube.com/watch?v=pjmaj-wtAPs' },
  ], "I'll try anything once the strokes")
  assert.equal(strokes.url, 'https://www.youtube.com/watch?v=pjmaj-wtAPs')

  const topic = pickSong([
    { title: 'Song (Live)', channel: 'Fan Channel', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' },
    { title: 'Song', channel: 'Artist - Topic', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' },
  ], 'Song Artist')
  assert.equal(topic.url, 'https://www.youtube.com/watch?v=bbbbbbbbbbb')
})

test('a file still uploading is not sent again by the retry loop', async () => {
  const { setSocket } = await import('../src/wa/context.js')
  const { queueMedia, flush } = await import('../src/wa/outbox.js')
  const { writeFile, mkdir } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const sent = []
  setSocket({ async sendMessage(jid, content) { await wait(1500); sent.push(content.fileName); return { key: { id: 'x' } } } })
  await mkdir(process.env.DATA_DIR, { recursive: true })
  const file = join(process.env.DATA_DIR, 'song.mp3')
  await writeFile(file, 'ID3 fake audio')
  const sending = queueMedia('923000000001@s.whatsapp.net', file, 'song.mp3')
  await wait(800) // upload in progress
  await flush()
  assert.deepEqual(await sending, { ok: true })
  assert.deepEqual(sent, ['song.mp3'])
  setSocket(null)
})

test('a routing mistake cannot drop, duplicate or misdirect an order', async () => {
  const { plan } = await import('../src/dispatch.js')
  for (const jobs of [
    [{ ids: [1], title: 'missing second message' }],
    [{ ids: [1, 1], title: 'duplicate' }],
    [{ ids: [1, 2], task: 99 }],
  ]) assert.throws(() => plan(JSON.stringify({ jobs }), 2, []))
  const msg = parse(textMsg({ from: FRIEND, text: 'stop', quoted: { isForwarded: true } }))
  assert.equal(msg.forwarded, true)
})

test('switching to dispatch keeps the old chat for follow-ups', async () => {
  const { state } = await import('../src/state.js')
  const { dispatcher } = await import('../src/brain.js')
  state.brain = { sessionId: 'old', primed: true }
  const router = dispatcher()
  assert.equal(router.dispatcher, true)
  assert.equal(router.sessionId, undefined)
  assert.equal(dispatcher(), router)
  assert.deepEqual(state.tasks.map(t => t.sessionId), ['old'])
})

test('quota is reserved before the send and survives state reload', async () => {
  const { setSocket } = await import('../src/wa/context.js')
  const outgoing = await import('../src/outgoing.js')
  const stateStore = await import('../src/state.js')
  const { LIMITS } = await import('../src/config.js')
  await stateStore.load()
  const to = '923333333333@s.whatsapp.net'
  const other = '923555555555@s.whatsapp.net'
  stateStore.state.sendReservations = Array.from({ length: LIMITS.sendPerHour - 1 }, () => ({ to: 'previous', at: Date.now() }))
  await stateStore.save()
  let sent = 0
  setSocket({ async sendMessage() { sent++; return { key: { id: 'x' } } } })
  const results = await Promise.all([outgoing.deliver(to, ['one']), outgoing.deliver(other, ['two'])])
  assert.equal(results.reduce((sum, item) => sum + item.sent, 0), 1)
  assert.equal(sent, 1)
  await stateStore.load()
  assert.equal(outgoing.room(to), 0)
  assert.equal((await outgoing.deliver(to, ['three'])).sent, 0)
  setSocket(null)
})

test('media retries reuse the same message id and immutable content', async () => {
  const { setSocket } = await import('../src/wa/context.js')
  const { queueMedia } = await import('../src/wa/outbox.js')
  const { writeFile, mkdir } = await import('node:fs/promises')
  const { join } = await import('node:path')
  await mkdir(process.env.DATA_DIR, { recursive: true })
  const file = join(process.env.DATA_DIR, 'retry.txt')
  await writeFile(file, 'original')
  const attempts = []
  setSocket({ async sendMessage(jid, content, options) {
    attempts.push({ id: options.messageId, value: content.document.toString() })
    if (attempts.length === 1) { await writeFile(file, 'changed'); throw new Error('mock disconnected') }
    return { key: { id: options.messageId } }
  } })
  assert.deepEqual(await queueMedia('923000000001@s.whatsapp.net', file, 'retry.txt'), { ok: true })
  assert.equal(attempts.length, 2)
  assert.ok(attempts[0].id)
  assert.deepEqual(attempts[0], attempts[1])
  assert.equal(attempts[0].value, 'original')
  setSocket(null)
})
