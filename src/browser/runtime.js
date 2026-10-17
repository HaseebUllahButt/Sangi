import { chromium } from 'playwright'
import { ROOT } from '../config.js'
import { browserConfig } from './config.js'
import { BrowserStateVault } from './state-vault.js'
import { BrowserSessionManager } from './session-manager.js'
import { createObscuraBrowserType } from './obscura.js'

let manager

export function browserSessionManager() {
  if (manager) return manager
  const config = browserConfig(process.env, ROOT)
  const vault = new BrowserStateVault({ rootDir: config.stateDir, key: config.key })
  const isObscura = config.engine === 'obscura'
  const browserType = isObscura ? createObscuraBrowserType(config.obscuraEndpoint, chromium) : chromium
  manager = new BrowserSessionManager({
    vault,
    browserType,
    executablePath: config.executablePath,
    ...(process.env.SANGI_ISOLATED === '1' ? { launchOptions: { proxy: { server: 'http://127.0.0.1:3128' } } } : {}),
  })
  return manager
}
