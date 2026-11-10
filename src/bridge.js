import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { writeFile, mkdir, chmod } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { FILES, DIRS } from './config.js'
import { scoped } from './log.js'

// A small local web server for the `sangi` command. Only programs on this
// machine that can read data/bridge.json (the owner's account) can use it.

const log = scoped('bridge')
let server = null

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > 1_000_000) { reject(new Error('too large')); req.destroy() } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const same = (a, b) => {
  const x = Buffer.from(String(a || ''))
  const y = Buffer.from(String(b || ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

export async function start(run) {
  const key = randomBytes(24).toString('hex')
  server = http.createServer(async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    try {
      if (req.method !== 'POST' || req.url !== '/run' || !same(req.headers['x-sangi-key'], key)) return reply(403, { error: 'forbidden' })
      const body = JSON.parse(await readBody(req) || '{}')
      reply(200, { output: String(await run(String(body.command || ''), body.args || {}) ?? '') })
    } catch (err) {
      log('request failed:', err.message)
      reply(200, { output: `Failed: ${err.message}` })
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  // Written twice: in the data folder, and in the assistant folder where the
  // brain chat runs, so the sangi command finds it either way.
  for (const file of [FILES.bridge, join(DIRS.assistant, '.sangi-bridge.json')]) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, JSON.stringify({ url, key }), { mode: 0o600 })
    await chmod(file, 0o600)
  }
  log('listening on', url)
  return { url, key }
}

export function stop() {
  server?.close()
}
