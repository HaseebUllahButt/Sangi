import { readFile } from 'node:fs/promises'

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

export async function resolveBrowserUser(sessionFile, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('OpenCode session ID is required')
  if (process.env.SANGI_ISOLATED === '1') {
    if (process.env.SANGI_GROUP_SESSION === '1') throw new Error('Authenticated browser use is only available in direct chats')
    if (!/^[a-f0-9]{24}$/.test(process.env.SANGI_BROWSER_USER || '')) throw new Error('Private browser identity is missing')
    return process.env.SANGI_BROWSER_USER
  }
  const sessions = JSON.parse(await readFile(sessionFile, 'utf8'))
  const match = Object.entries(sessions).find(([, id]) => id === sessionId)
  if (!match) throw new Error('No WhatsApp conversation is mapped to this OpenCode session')
  const chatId = match[0].split('::')[0]
  if (process.env.SANGI_GROUP_SESSION === '1' || chatId.endsWith('@g.us')) throw new Error('Authenticated browser use is only available in direct chats')
  return chatId
}

export async function runAgentBrowser({ manager, sessionFile, sessionId, code }) {
  if (typeof manager?.run !== 'function') throw new TypeError('manager.run must be a function')
  if (typeof code !== 'string' || !code.trim()) throw new Error('browser code is required')
  if (code.length > 20_000) throw new Error('browser code exceeds 20000 characters')
  const userId = await resolveBrowserUser(sessionFile, sessionId)
  return manager.run(
    { userId, service: 'web', account: 'default' },
    async ({ page, context, browser }) => {
      page.setDefaultTimeout(15_000)
      page.setDefaultNavigationTimeout(45_000)
      const silentConsole = { log() {}, info() {}, warn() {}, error() {}, debug() {} }
      const execute = new AsyncFunction('page', 'browserContext', 'browser', 'console', `"use strict";\n${code}`)
      const result = await execute(page, context, browser, silentConsole)
      const text = typeof result === 'string' ? result : JSON.stringify(result ?? { ok: true })
      if (text.length > 20_000) return `${text.slice(0, 20_000)}\n[truncated]`
      return text
    },
  )
}
