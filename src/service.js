import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { ROOT, RESTART_EXIT_CODE } from './config.js'

export async function brainIsHealthy(base) {
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/global/health`, { signal: AbortSignal.timeout(2000) })
    return res.ok && (await res.json()).healthy === true
  } catch { return false }
}

// Own only the processes we start. An already running or remote brain stays
// external; a locally managed brain lives and exits with the WhatsApp process.
export async function runService({
  env = process.env, launch = spawn, probe = brainIsHealthy, wait = delay,
  signals = process, log = console.log, startupTimeoutMs = 30_000,
  manageBrain = false,
} = {}) {
  const base = env.OPENCODE_URL || 'http://127.0.0.1:4096'
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('OPENCODE_URL must use HTTP or HTTPS')
  const managed = []
  let stopped = false
  let signalCode = 0
  const stop = signal => {
    stopped = true
    signalCode = signal === 'SIGINT' ? 130 : 143
    for (const process of managed) if (!process.exited) process.child.kill('SIGTERM')
  }
  const interrupt = () => stop('SIGINT')
  const terminate = () => stop('SIGTERM')
  signals.on('SIGINT', interrupt)
  signals.on('SIGTERM', terminate)
  function start(command, args) {
    const child = launch(command, args, { cwd: ROOT, env, stdio: 'inherit' })
    const process = { child, exited: false }
    process.done = new Promise(resolve => {
      child.once('exit', (code, signal) => { process.exited = true; resolve({ code, signal }) })
      child.once('error', error => { process.exited = true; resolve({ code: 1, error }) })
    })
    managed.push(process)
    return process
  }
  try {
    let brain
    if (manageBrain && !await probe(base)) {
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        throw new Error('The configured remote brain is unavailable. Start it before starting the bot.')
      }
      if (stopped) return signalCode
      log('Starting the local brain.')
      brain = start('opencode', ['serve', '--hostname', url.hostname.replace(/^\[|\]$/g, ''), '--port', url.port || (url.protocol === 'https:' ? '443' : '80')])
      const deadline = Date.now() + startupTimeoutMs
      let ready = false
      while (!stopped && Date.now() < deadline) {
        if (brain.exited) {
          const result = await brain.done
          throw new Error(result.error ? `Could not start opencode: ${result.error.message}` : 'The brain exited during startup.')
        }
        if (await probe(base)) { ready = true; break }
        await wait(250)
      }
      if (stopped) return signalCode
      if (!ready) throw new Error('The local brain did not become ready before the startup deadline.')
    }
    if (stopped) return signalCode
    while (!stopped) {
      log('Starting WhatsApp.')
      const bot = start(process.execPath, ['src/index.js'])
      const completed = await Promise.race([
        bot.done.then(result => ({ source: 'bot', ...result })),
        ...(brain ? [brain.done.then(result => ({ source: 'brain', ...result }))] : []),
      ])
      if (stopped) return signalCode
      if (completed.error) throw completed.error
      if (completed.source === 'brain') throw new Error('The brain exited while WhatsApp was running.')
      if (completed.code !== RESTART_EXIT_CODE) return completed.code ?? 1
      managed.splice(managed.indexOf(bot), 1)
      log('Restart requested; reloading WhatsApp.')
    }
    return signalCode
  } finally {
    signals.off('SIGINT', interrupt)
    signals.off('SIGTERM', terminate)
    for (const process of managed) if (!process.exited) process.child.kill('SIGTERM')
    await Promise.all(managed.map(process => process.done))
  }
}
