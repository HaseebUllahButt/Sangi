// The live socket lives here so that modules can reach it without importing
// the connection module, which would create a cycle (connection -> handler ->
// messaging -> connection).

let sock = null

export function setSocket(next) {
  sock = next
}

export function socket() {
  return sock
}

export function requireSocket() {
  if (!sock) throw new Error('WhatsApp socket is not connected')
  return sock
}
