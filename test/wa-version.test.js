import './helpers.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_CONNECTION_CONFIG } from '@whiskeysockets/baileys'
import * as store from '../src/state.js'
import { rememberVersion, rejectVersion, resolveVersion } from '../src/wa/version.js'

test('a rejected WhatsApp version triggers a fresh lookup and a different version', async (t) => {
  const previous = [2, 3000, 1056670189]
  const current = [2, 3000, 1056670190]
  const updated = [2, 3000, 1056670191]
  await rememberVersion(previous)

  let live = current
  const fetchVersion = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://web.whatsapp.com/sw.js')
    assert.equal(options.cache, 'no-store')
    assert.ok(options.signal instanceof AbortSignal)
    return new Response(`{"client_revision":${live[2]}}`)
  })

  assert.deepEqual(await resolveVersion(), current)
  rejectVersion(current)
  assert.deepEqual(await resolveVersion(), previous)
  rejectVersion(previous)
  assert.deepEqual(await resolveVersion(), DEFAULT_CONNECTION_CONFIG.version)
  rejectVersion(DEFAULT_CONNECTION_CONFIG.version)
  live = updated
  assert.deepEqual(await resolveVersion(), updated)
  assert.equal(fetchVersion.mock.callCount(), 4)
  await rememberVersion(updated)
})

test('a failed WhatsApp version lookup uses the version that last signed in, even after restart', async (t) => {
  const lastAccepted = [2, 3000, 1056670192]
  await rememberVersion(lastAccepted)
  store.reset()
  await store.load()
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }))

  assert.deepEqual(await resolveVersion(), lastAccepted)
  rejectVersion(lastAccepted)
  assert.deepEqual(await resolveVersion(), DEFAULT_CONNECTION_CONFIG.version)
  rejectVersion(DEFAULT_CONNECTION_CONFIG.version)
  assert.deepEqual(await resolveVersion(), lastAccepted)
})
