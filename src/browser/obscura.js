import { chromium } from 'playwright'

// Obscura is a Rust headless browser for agents — REST/CDP compatible,
// 30MB vs 200MB+, instant start, ~85ms page load. Speak CDP so
// Playwright can connect via connectOverCDP.
//
// Per-user isolation stays in BrowserStateVault: each WhatsApp user
// (Ali vs Sara) gets own encrypted storageState file keyed by
// userId+service+account. Obscura just renders, vault keeps logins.

export function createObscuraBrowserType(endpoint, fallback = chromium) {
  const cdpEndpoint = String(endpoint || 'http://127.0.0.1:9222').trim()
  return {
    async launch(options) {
      try {
        // Try Obscura daemon first — fast path
        const httpEndpoint = cdpEndpoint.startsWith('http') ? cdpEndpoint : `http://${cdpEndpoint}`
        const browser = await chromium.connectOverCDP(httpEndpoint)
        return browser
      } catch (err) {
        // Daemon not up — fallback to regular chromium so task still succeeds
        // Caller sees no difference; vault still persists per-user state
        if (fallback && typeof fallback.launch === 'function') {
          return fallback.launch(options)
        }
        throw new Error(`Obscura not reachable at ${cdpEndpoint}: ${err.message}`)
      }
    },
  }
}

export async function isObscuraReachable(endpoint) {
  const url = String(endpoint || 'http://127.0.0.1:9222').trim()
  const httpUrl = url.startsWith('http') ? url : `http://${url}`
  // CDP json/version probe — lightweight check
  const probe = `${httpUrl.replace(/\/$/, '')}/json/version`
  try {
    const res = await fetch(probe, { method: 'GET' })
    return res.ok
  } catch {
    return false
  }
}
