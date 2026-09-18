export async function runBrowserPersistenceCheck(manager, userId) {
  if (typeof manager?.run !== 'function') throw new TypeError('manager.run must be a function')
  if (typeof userId !== 'string' || !userId.trim()) {
    throw new Error('userId must be a nonempty string')
  }
  return manager.run(
    { userId: userId.trim(), service: 'sangi-browser-check', account: 'default' },
    async ({ page }) => {
      await page.goto('https://example.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 })
      const count = await page.evaluate(() => {
        const key = 'sangi-persistence-check'
        const next = Number.parseInt(localStorage.getItem(key) || '0', 10) + 1
        localStorage.setItem(key, String(next))
        return next
      })
      return { count, title: await page.title() }
    },
  )
}
