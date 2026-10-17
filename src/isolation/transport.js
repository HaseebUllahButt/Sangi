import http from 'node:http'
import https from 'node:https'

export function requestBackend(backend, url, { method = 'GET', headers = {}, body, signal, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const client = backend?.socketPath || target.protocol === 'http:' ? http : https
    const request = client.request(backend?.socketPath ? {
      socketPath: backend.socketPath, path: target.pathname + target.search, method, headers, signal,
    } : { protocol: target.protocol, hostname: target.hostname, port: target.port, path: target.pathname + target.search, method, headers, signal }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('aborted', () => reject(Object.assign(new Error('Response connection closed'), { requestSent: true })))
      response.on('error', error => reject(Object.assign(error, { requestSent: true })))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode,
          text: async () => text, json: async () => JSON.parse(text) })
      })
    })
    let sent = false
    request.on('finish', () => { sent = true })
    request.on('error', error => reject(Object.assign(error, { requestSent: sent })))
    request.setTimeout(timeoutMs, () => request.destroy(new Error('Engine response timeout')))
    request.end(body)
  })
}
