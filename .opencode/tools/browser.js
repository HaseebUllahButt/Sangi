import { join } from 'node:path'
import { tool } from '@opencode-ai/plugin'
import { browserSessionManager } from '../../src/browser/runtime.js'
import { runAgentBrowser } from '../../src/browser/agent-browser.js'

export default tool({
  description: 'Run JavaScript with Playwright in the current WhatsApp user’s encrypted persistent browser. The code receives page, browserContext, and browser. Navigate, inspect, interact, download, and return concise text or JSON. Authentication state is saved after every call. Never use console output or expose credentials.',
  args: {
    code: tool.schema.string().max(20_000).describe('Async Playwright JavaScript body. Use await and return concise text or JSON.'),
  },
  async execute({ code }, context) {
    return runAgentBrowser({
      manager: browserSessionManager(),
      sessionFile: join(context.worktree, 'creds', 'wa-sessions.json'),
      sessionId: context.sessionID,
      code,
    })
  },
})
