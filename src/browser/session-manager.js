import { chromium } from 'playwright'

function withTimeout(promise, timeoutMs, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs)
  })
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer))
}

export class BrowserSessionManager {
  constructor({
    vault,
    browserType = chromium,
    executablePath,
    headless = true,
    launchOptions = {},
    taskTimeoutMs = 120_000,
    cleanupTimeoutMs = 10_000,
  }) {
    if (!vault) throw new Error('vault is required')
    if (!Number.isFinite(taskTimeoutMs) || taskTimeoutMs <= 0) {
      throw new Error('browser taskTimeoutMs must be positive')
    }
    if (!Number.isFinite(cleanupTimeoutMs) || cleanupTimeoutMs <= 0) {
      throw new Error('browser cleanupTimeoutMs must be positive')
    }
    this.vault = vault
    this.browserType = browserType
    this.executablePath = executablePath
    this.headless = headless
    this.launchOptions = launchOptions
    this.taskTimeoutMs = taskTimeoutMs
    this.cleanupTimeoutMs = cleanupTimeoutMs
    this.queues = new Map()
  }

  run(identity, task) {
    if (typeof task !== 'function') throw new TypeError('browser task must be a function')
    const profileId = this.vault.profileId(identity)
    const previous = this.queues.get(profileId) || Promise.resolve()
    const start = () => this.session(identity, profileId, task)
    const current = previous.then(start, start)
    this.queues.set(profileId, current)
    return current.finally(() => {
      if (this.queues.get(profileId) === current) this.queues.delete(profileId)
    })
  }

  async session(identity, profileId, task) {
    const stored = await this.vault.load(identity)
    const options = { headless: this.headless, ...this.launchOptions }
    if (this.executablePath) options.executablePath = this.executablePath
    const browser = await this.browserType.launch(options)

    let context
    let page
    try {
      context = await browser.newContext(stored === undefined ? {} : { storageState: stored })
      page = await context.newPage()
    } catch (err) {
      try {
        await withTimeout(
          browser.close(),
          this.cleanupTimeoutMs,
          `browser close timed out after ${this.cleanupTimeoutMs}ms`,
        )
      } catch {}
      throw err
    }

    let result
    let failure
    try {
      result = await withTimeout(
        Promise.resolve().then(() => task({ browser, context, page, profileId })),
        this.taskTimeoutMs,
        `browser task timed out after ${this.taskTimeoutMs}ms`,
      )
    } catch (err) {
      failure = err
    }

    try {
      const fresh = await withTimeout(
        context.storageState({ indexedDB: true }),
        this.cleanupTimeoutMs,
        `browser state capture timed out after ${this.cleanupTimeoutMs}ms`,
      )
      await this.vault.save(identity, fresh)
    } catch (err) {
      if (failure === undefined) failure = err
    }

    try {
      await withTimeout(
        browser.close(),
        this.cleanupTimeoutMs,
        `browser close timed out after ${this.cleanupTimeoutMs}ms`,
      )
    } catch (err) {
      if (failure === undefined) failure = err
    }

    if (failure !== undefined) throw failure
    return result
  }
}
