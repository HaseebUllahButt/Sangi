import http from 'node:http'
import net from 'node:net'
import { lookup } from 'node:dns/promises'
import { chmod } from 'node:fs/promises'

const reservedV6 = new net.BlockList()
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) reservedV6.addSubnet(address, prefix, 'ipv6')

export function publicAddress(address) {
  const ip = address.toLowerCase()
  if (net.isIP(ip) === 4) {
    const [a, b, c] = ip.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113))
  }
  return net.isIP(ip) === 6 && /^[23]/.test(ip) && !reservedV6.check(ip, 'ipv6')
}

export async function publicTarget(hostname, port, resolve = lookup) {
  const host = hostname.replace(/^\[|\]$/g, '')
  if (![80, 443, 8080, 8443].includes(Number(port))) throw new Error('Outbound port is not allowed')
  const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await resolve(host, { all: true })
  if (!addresses.length || addresses.some(entry => !publicAddress(entry.address))) throw new Error('Private network destinations are not allowed')
  return addresses.find(entry => entry.family === 4) || addresses[0]
}

// The sandbox has no network interface except its own loopback. Its only
// outbound network route is this private Unix-socket HTTP proxy. DNS is checked
// and pinned before connecting, so redirects and rebinding cannot reach LAN,
// metadata endpoints, host services, or another user's engine.
export async function startEgress(socketPath) {
  const server = http.createServer(async (req, res) => {
    try {
      const target = new URL(req.url)
      if (target.protocol !== 'http:') throw new Error('Use CONNECT for HTTPS')
      const address = await publicTarget(target.hostname, target.port || 80)
      const headers = { ...req.headers, host: target.host }
      delete headers['proxy-authorization']
      delete headers['proxy-connection']
      const upstream = http.request(target, { headers, method: req.method, agent: false,
        lookup: (_host, _options, done) => done(null, address.address, address.family),
      }, response => { res.writeHead(response.statusCode, response.headers); response.pipe(res) })
      upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('Upstream request failed') })
      upstream.setTimeout(30_000, () => upstream.destroy())
      req.pipe(upstream)
    } catch { res.writeHead(403); res.end('Destination is not available from this isolated workspace') }
  })
  server.on('connect', async (req, client, head) => {
    try {
      const target = new URL(`https://${req.url}`)
      const address = await publicTarget(target.hostname, target.port || 443)
      const upstream = net.connect({ host: address.address, port: Number(target.port || 443), family: address.family })
      upstream.setTimeout(120_000, () => upstream.destroy())
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) upstream.write(head)
        upstream.pipe(client); client.pipe(upstream)
      })
      upstream.on('error', () => client.destroy())
      client.on('error', () => upstream.destroy())
      client.on('close', () => upstream.destroy())
    } catch { client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n') }
  })
  server.on('clientError', (_error, socket) => socket.destroy())
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
  await chmod(socketPath, 0o600)
  return server
}
