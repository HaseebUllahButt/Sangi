// Runs inside the namespace. The controller reaches OpenCode through a private
// Unix socket; provider/browser traffic can leave only through the public proxy.
import net from 'node:net'
import { spawn } from 'node:child_process'
import { chmod } from 'node:fs/promises'

const proxy = net.createServer(client => {
  const upstream = net.connect('/run/sangi/egress.sock')
  client.pipe(upstream); upstream.pipe(client)
  client.on('error', () => upstream.destroy())
  upstream.on('error', () => client.destroy())
  client.on('close', () => upstream.destroy())
})
await new Promise(resolve => proxy.listen(3128, '127.0.0.1', resolve))
const bridge = net.createServer(client => {
  const upstream = net.connect(4096, '127.0.0.1')
  client.pipe(upstream); upstream.pipe(client)
  client.on('error', () => upstream.destroy())
  upstream.on('error', () => client.destroy())
  client.on('close', () => upstream.destroy())
})
await new Promise(resolve => bridge.listen('/run/sangi/brain.sock', resolve))
await chmod('/run/sangi/brain.sock', 0o600)
const child = spawn('/opt/opencode', ['serve', '--hostname', '127.0.0.1', '--port', '4096'], { stdio: 'inherit', env: process.env })
child.on('error', error => { console.error(error.message); process.exit(1) })
child.on('exit', code => process.exit(code ?? 1))
process.on('SIGTERM', () => { child.kill('SIGTERM'); proxy.close(); bridge.close() })
