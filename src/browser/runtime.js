import { ROOT } from '../../lib/config.js'
import { browserConfig } from './config.js'
import { BrowserStateVault } from './state-vault.js'
import { BrowserSessionManager } from './session-manager.js'

let manager

export function browserSessionManager() {
  if (manager) return manager
  const config = browserConfig(process.env, ROOT)
  const vault = new BrowserStateVault({ rootDir: config.stateDir, key: config.key })
  manager = new BrowserSessionManager({
    vault,
    executablePath: config.executablePath,
  })
  return manager
}
