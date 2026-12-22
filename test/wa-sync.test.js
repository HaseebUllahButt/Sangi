import test from 'node:test'
import assert from 'node:assert/strict'
import * as identity from '../src/wa/identity.js'
import { parse } from '../src/wa/incoming.js'
import { protectSignalLogs } from '../src/log.js'

test('linked-device messages are identified as ours at chat intake', () => {
  identity.adoptSocketUser({ id: '923000000000:5@s.whatsapp.net', lid: '100000000001@lid' })
  for (const remoteJid of ['923000000000:1@s.whatsapp.net', '100000000001:1@lid']) {
    const message = parse({
      key: { remoteJid, id: 'self' },
      message: { conversation: 'sent from phone' },
    })
    assert.equal(message.fromMe, true)
  }
})

test('status posts and newsletters cannot become chat requests', () => {
  for (const remoteJid of ['status@broadcast', 'updates@newsletter']) {
    assert.equal(parse({
      key: { remoteJid, participant: '923000000000@s.whatsapp.net', id: 'post' },
      message: { conversation: 'a post' },
    }), null)
  }
})

test('Signal session details stay out of the logs', () => {
  const lines = []
  const logger = { info: (...args) => lines.push(args), warn: (...args) => lines.push(args) }
  protectSignalLogs(logger)
  const record = { privateKey: 'example' }
  logger.info('Closing session:', record)
  logger.info('Opening session:', record)
  logger.info('Removing old closed session:', record)
  logger.warn('Session already closed', record)
  logger.info('Other info', 1)
  logger.warn('Other warning', 2)
  assert.deepEqual(lines, [['Session already closed'], ['Other info', 1], ['Other warning', 2]])
})
