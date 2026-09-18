import { join } from 'node:path'

export function browserConfig(env = process.env, cwd = process.cwd()) {
  const encoded = String(env.BROWSER_STATE_KEY || '').trim()
  if (!encoded) throw new Error('BROWSER_STATE_KEY is required')
  const key = Buffer.from(encoded, 'base64')
  if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
    throw new Error('BROWSER_STATE_KEY must be standard base64 for exactly 32 bytes')
  }
  return {
    key,
    stateDir: env.BROWSER_STATE_DIR || join(cwd, 'runtime', 'browser-state'),
    executablePath: env.BROWSER_EXECUTABLE_PATH || undefined,
  }
}
