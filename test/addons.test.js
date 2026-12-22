import { FRIEND, fakeSocket, textMsg, until } from './helpers.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const { DIRS } = await import('../src/config.js')
await mkdir(DIRS.addons, { recursive: true })
await writeFile(join(DIRS.addons, 'broken.js'), 'export const = 1')
await writeFile(join(DIRS.addons, 'club.js'), `
export const tools = [['club_card', 'Make a card.', {}, []]]
export const handle = async msg => msg.text === 'club' && (globalThis.clubUsed = true)
export const run = (name, args, msg, { file }) => file('club', '../card.txt', async path => {
  const { writeFile } = await import('node:fs/promises'); await writeFile(path, 'hello') })
`)
const { setSocket } = await import('../src/wa/context.js')
const { parse } = await import('../src/wa/incoming.js')
const sock = fakeSocket()
setSocket(sock)
const guest = await import('../src/guest.js')

test('a private add-on can answer a guest and send a file, and a broken one stops nothing', async () => {
  const msg = parse(textMsg({ from: FRIEND, text: 'club' }))
  await guest.receiveGuest(msg)
  assert.equal(globalThis.clubUsed, true)
  assert.equal(sock.sent.length, 0)
  const result = await guest._test.executeTool(guest._test.conversation(FRIEND), msg, 'club_card', {})
  assert.equal(result.ok, true)
  await until(() => sock.sent.length)
  assert.equal(sock.sent[0].jid, msg.chat)
  assert.equal(sock.sent[0].fileName, 'card.txt')
})
