import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { runService } from '../src/service.js'

function harness(onLaunch = () => {}) {
  const processes = []
  const signals = new EventEmitter()
  const launch = (command, args, options) => {
    const child = new EventEmitter()
    const record = { command, args, options, child, killed: [] }
    child.kill = signal => {
      record.killed.push(signal)
      queueMicrotask(() => child.emit('exit', null, signal))
    }
    processes.push(record)
    queueMicrotask(() => onLaunch(record, processes, signals))
    return child
  }
  return { processes, signals, launch, log: () => {}, wait: () => Promise.resolve() }
}

test('an available brain is reused, with no ownership of its process', async () => {
  for (const url of ['http://127.0.0.1:4096', 'https://brain.example.test']) {
    const h = harness(record => record.child.emit('exit', 0))
    const code = await runService({ ...h, manageBrain: true, env: { OPENCODE_URL: url }, probe: async () => true })
    assert.equal(code, 0)
    assert.equal(h.processes.length, 1)
    assert.deepEqual(h.processes[0].args, ['src/index.js'])
    assert.deepEqual(h.processes[0].killed, [])
    assert.equal(h.signals.listenerCount('SIGTERM'), 0)
  }
})

test('a managed brain becomes healthy before WhatsApp starts, and exits with it', async () => {
  let probes = 0
  const h = harness(record => {
    if (record.command !== 'opencode') record.child.emit('exit', 0)
  })
  const code = await runService({ ...h, manageBrain: true, env: { OPENCODE_URL: 'http://localhost:4300' }, probe: async () => ++probes >= 3 })
  assert.equal(code, 0)
  assert.equal(h.processes.length, 2)
  assert.deepEqual(h.processes[0].args, ['serve', '--hostname', 'localhost', '--port', '4300'])
  assert.deepEqual(h.processes[0].killed, ['SIGTERM'])
  assert.ok(probes >= 3)
})

test('an unavailable remote brain fails without starting any local process', async () => {
  const h = harness()
  await assert.rejects(runService({ ...h, manageBrain: true, env: { OPENCODE_URL: 'https://brain.example.test' }, probe: async () => false }), /remote brain is unavailable/)
  assert.equal(h.processes.length, 0)
})

test('startup timeout cleans up the managed brain and never starts WhatsApp', async () => {
  const h = harness()
  await assert.rejects(runService({ ...h, manageBrain: true, env: {}, probe: async () => false, startupTimeoutMs: 0 }), /startup deadline/)
  assert.equal(h.processes.length, 1)
  assert.deepEqual(h.processes[0].killed, ['SIGTERM'])
})

test('a brain crash stops WhatsApp and reports a service failure', async () => {
  let probes = 0
  const h = harness((record, processes) => {
    if (record.command !== 'opencode') processes[0].child.emit('exit', 1)
  })
  await assert.rejects(runService({ ...h, manageBrain: true, env: {}, probe: async () => ++probes > 1 }), /brain exited while WhatsApp/)
  assert.deepEqual(h.processes[1].killed, ['SIGTERM'])
})

test('a missing opencode executable fails instead of hanging startup', async () => {
  const h = harness(record => record.child.emit('error', new Error('spawn opencode ENOENT')))
  await assert.rejects(runService({ ...h, manageBrain: true, env: {}, probe: async () => false }), /Could not start opencode/)
  assert.equal(h.processes.length, 1)
})

test('Ctrl-C shuts down both managed processes and removes signal listeners', async () => {
  let probes = 0
  const h = harness((record, processes, signals) => {
    if (record.command !== 'opencode') signals.emit('SIGINT')
  })
  const code = await runService({ ...h, manageBrain: true, env: {}, probe: async () => ++probes > 1 })
  assert.equal(code, 130)
  for (const record of h.processes) assert.deepEqual(record.killed, ['SIGTERM'])
  assert.equal(h.signals.listenerCount('SIGINT'), 0)
  assert.equal(h.signals.listenerCount('SIGTERM'), 0)
})

test('an explicit bot restart relaunches WhatsApp without restarting the managed brain', async () => {
  const { RESTART_EXIT_CODE } = await import('../src/config.js')
  let probes = 0
  let botStarts = 0
  const h = harness(record => {
    if (record.command !== 'opencode') record.child.emit('exit', ++botStarts === 1 ? RESTART_EXIT_CODE : 0)
  })
  const code = await runService({ ...h, manageBrain: true, env: {}, probe: async () => ++probes > 1 })
  assert.equal(code, 0)
  assert.equal(h.processes.filter(record => record.command === 'opencode').length, 1)
  assert.equal(botStarts, 2)
  assert.deepEqual(h.processes[0].killed, ['SIGTERM'])
})


test('the production launcher starts only the controller; per-user engines are provisioned privately', async () => {
  const h = harness(record => record.child.emit('exit', 0))
  const code = await runService({ ...h, env: {}, probe: async () => assert.fail('shared brain must not be used') })
  assert.equal(code, 0)
  assert.equal(h.processes.length, 1)
  assert.deepEqual(h.processes[0].args, ['src/index.js'])
})
