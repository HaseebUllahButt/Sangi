import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browserConfig } from '../src/browser/config.js'
import { BrowserStateVault } from '../src/browser/state-vault.js'
import { BrowserSessionManager } from '../src/browser/session-manager.js'
import { runBrowserPersistenceCheck } from '../src/browser/persistence-check.js'
import { resolveBrowserUser, runAgentBrowser } from '../src/browser/agent-browser.js'

const KEY_B64 = Buffer.alloc(32, 7).toString('base64')
const OTHER_KEY_B64 = Buffer.alloc(32, 9).toString('base64')

const ALICE = { userId: 'alice-01', service: 'gmail', account: 'work' }

function realisticState(tag = 'v1') {
  return {
    cookies: [
      {
        name: 'session',
        value: `tok-${tag}`,
        domain: '.example.com',
        path: '/',
        expires: 1893456000,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      },
    ],
    origins: [
      {
        origin: 'https://example.com',
        localStorage: [{ name: 'auth', value: `{"token":"tok-${tag}"}` }],
        indexedDB: [
          {
            name: 'keystore',
            version: 1,
            stores: [{ name: 'keys', records: [{ key: 'sk', value: `idb-${tag}` }] }],
          },
        ],
      },
    ],
  }
}

async function scratchDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sangi-browser-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function makeVault(dir, key = KEY_B64) {
  return new BrowserStateVault({ rootDir: dir, key: Buffer.from(key, 'base64') })
}

function fakeBrowserType(state, { storageStateError, closeError, hangStorageState, hangClose } = {}) {
  const launches = []
  const contexts = []
  const browser = {
    closed: false,
    async newContext(options = {}) {
      const context = {
        options,
        storageStateCalls: [],
        state,
        async newPage() {
          return { name: 'only-page' }
        },
        async storageState(opts) {
          context.storageStateCalls.push(opts)
          if (hangStorageState) return new Promise(() => {})
          if (storageStateError) throw storageStateError
          return context.state
        },
      }
      contexts.push(context)
      return context
    },
    async close() {
      browser.closed = true
      if (hangClose) return new Promise(() => {})
      if (closeError) throw closeError
    },
  }
  const browserType = {
    async launch(options) {
      launches.push(options)
      return browser
    },
  }
  return { browserType, browser, launches, contexts }
}

test('browserConfig accepts a valid key and defaults', async (t) => {
  const dir = await scratchDir(t)
  const cfg = browserConfig({ BROWSER_STATE_KEY: KEY_B64 }, dir)
  assert.deepEqual(cfg.key, Buffer.alloc(32, 7))
  assert.equal(cfg.stateDir, join(dir, 'runtime', 'browser-state'))
  assert.equal(cfg.executablePath, undefined)
})

test('browserConfig honors state dir and executable overrides', async (t) => {
  const dir = await scratchDir(t)
  const cfg = browserConfig(
    {
      BROWSER_STATE_KEY: KEY_B64,
      BROWSER_STATE_DIR: join(dir, 'custom'),
      BROWSER_EXECUTABLE_PATH: '/usr/bin/chromium',
    },
    dir,
  )
  assert.equal(cfg.stateDir, join(dir, 'custom'))
  assert.equal(cfg.executablePath, '/usr/bin/chromium')
})

test('browserConfig rejects missing, malformed and wrong-length keys', () => {
  assert.throws(() => browserConfig({}), /BROWSER_STATE_KEY is required/)
  assert.throws(() => browserConfig({ BROWSER_STATE_KEY: '   ' }), /BROWSER_STATE_KEY is required/)
  assert.throws(
    () => browserConfig({ BROWSER_STATE_KEY: '!!!not-base64!!!' }),
    /standard base64 for exactly 32 bytes/,
  )
  assert.throws(
    () => browserConfig({ BROWSER_STATE_KEY: Buffer.alloc(16, 1).toString('base64') }),
    /standard base64 for exactly 32 bytes/,
  )
  const valid = Buffer.alloc(32, 3).toString('base64')
  assert.throws(
    () => browserConfig({ BROWSER_STATE_KEY: `${valid}#` }),
    /standard base64 for exactly 32 bytes/,
  )
})

test('vault round-trips a realistic storage state without leaking identity', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  const state = realisticState()
  const id = await vault.save(ALICE, state)
  assert.match(id, /^[0-9a-f]{64}$/)
  assert.equal(vault.profileId(ALICE), id)
  assert.deepEqual(await vault.load(ALICE), state)

  const files = await readdir(dir)
  assert.equal(files.length, 1)
  const raw = await readFile(join(dir, files[0]), 'utf8')
  for (const leaked of ['alice-01', 'gmail', 'work', 'tok-v1', 'idb-v1', 'session']) {
    assert.ok(!files[0].includes(leaked), `filename leaks ${leaked}`)
    assert.ok(!raw.includes(leaked), `file contents leak ${leaked}`)
  }

  const payload = JSON.parse(raw)
  assert.deepEqual(Object.keys(payload).sort(), ['ciphertext', 'iv', 'tag', 'version'])
  assert.equal(payload.version, 1)
  for (const field of ['iv', 'tag', 'ciphertext']) {
    assert.match(payload[field], /^[A-Za-z0-9+/]+={0,2}$/)
  }
  assert.equal((await stat(join(dir, files[0]))).mode & 0o777, 0o600)
})

test('vault isolates distinct account, user and service identities', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  const ids = [
    ALICE,
    { ...ALICE, account: 'personal' },
    { ...ALICE, userId: 'bob-02' },
    { ...ALICE, service: 'outlook' },
  ]
  const profileIds = ids.map((i) => vault.profileId(i))
  assert.equal(new Set(profileIds).size, 4)
  for (const [n, identity] of ids.entries()) {
    await vault.save(identity, realisticState(`u${n}`))
  }
  for (const [n, identity] of ids.entries()) {
    assert.deepEqual(await vault.load(identity), realisticState(`u${n}`))
  }
  assert.equal((await readdir(dir)).filter((f) => f.endsWith('.json')).length, 4)
})

test('vault returns undefined only when no state exists', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  assert.equal(await vault.load(ALICE), undefined)
})

test('vault constructor rejects missing rootDir and invalid keys', () => {
  const key = Buffer.from(KEY_B64, 'base64')
  assert.throws(() => new BrowserStateVault({ key }), /rootDir is required/)
  assert.throws(() => new BrowserStateVault({ rootDir: '   ', key }), /rootDir is required/)
  assert.throws(() => new BrowserStateVault({ rootDir: 42, key }), /rootDir is required/)
  assert.throws(
    () => new BrowserStateVault({ rootDir: '/tmp/x', key: Buffer.alloc(31) }),
    /exactly 32 bytes/,
  )
  assert.throws(
    () => new BrowserStateVault({ rootDir: '/tmp/x', key: 'x'.repeat(32) }),
    /exactly 32 bytes/,
  )
  assert.throws(
    () => new BrowserStateVault({ rootDir: '/tmp/x', key: new Uint8Array(32) }),
    /exactly 32 bytes/,
  )
})

test('tampered state and a wrong key both fail to load', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  await vault.save(ALICE, realisticState())

  const wrongKeyVault = makeVault(dir, OTHER_KEY_B64)
  const validPath = join(dir, `${vault.profileId(ALICE)}.json`)
  const wrongKeyPath = join(dir, `${wrongKeyVault.profileId(ALICE)}.json`)
  assert.notEqual(validPath, wrongKeyPath)
  await copyFile(validPath, wrongKeyPath)
  await assert.rejects(wrongKeyVault.load(ALICE))

  const payload = JSON.parse(await readFile(validPath, 'utf8'))
  payload.ciphertext = `${payload.ciphertext.slice(0, -1)}A`
  await writeFile(validPath, JSON.stringify(payload))
  await assert.rejects(vault.load(ALICE))
})

test('session manager loads state, uses one page, persists changed state', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  await vault.save(ALICE, realisticState('before'))

  const changed = realisticState('after')
  const fake = fakeBrowserType(changed)
  const mgr = new BrowserSessionManager({ vault, browserType: fake.browserType })

  const result = await mgr.run(ALICE, async ({ browser, context, page, profileId }) => {
    assert.equal(browser, fake.browser)
    assert.equal(context, fake.contexts[0])
    assert.equal(page.name, 'only-page')
    assert.equal(profileId, vault.profileId(ALICE))
    return 'task-result'
  })

  assert.equal(result, 'task-result')
  assert.equal(fake.launches.length, 1)
  assert.equal(fake.launches[0].headless, true)
  assert.ok(!('executablePath' in fake.launches[0]))
  assert.deepEqual(fake.contexts[0].options, { storageState: realisticState('before') })
  assert.deepEqual(fake.contexts[0].storageStateCalls, [{ indexedDB: true }])
  assert.equal(fake.browser.closed, true)
  assert.deepEqual(await vault.load(ALICE), changed)
})

test('session manager passes configured executablePath and launchOptions', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  const fake = fakeBrowserType(realisticState())
  const mgr = new BrowserSessionManager({
    vault,
    browserType: fake.browserType,
    executablePath: '/opt/chrome/chrome',
    headless: false,
    launchOptions: { slowMo: 25, args: ['--no-sandbox'] },
  })
  await mgr.run(ALICE, async () => {})
  assert.deepEqual(fake.launches[0], {
    headless: false,
    slowMo: 25,
    args: ['--no-sandbox'],
    executablePath: '/opt/chrome/chrome',
  })
  assert.deepEqual(fake.contexts[0].options, {})
})

test('callback failure still persists changed state and rethrows the original error', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  const changed = realisticState('after')
  const fake = fakeBrowserType(changed)
  const mgr = new BrowserSessionManager({ vault, browserType: fake.browserType })

  const boom = new Error('task exploded')
  const caught = await mgr
    .run(ALICE, async () => {
      throw boom
    })
    .then(
      () => null,
      (err) => err,
    )

  assert.equal(caught, boom)
  assert.deepEqual(fake.contexts[0].storageStateCalls, [{ indexedDB: true }])
  assert.deepEqual(await vault.load(ALICE), changed)
  assert.equal(fake.browser.closed, true)
})

test('persist and close failures do not mask the original callback error', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  const boom = new Error('task exploded')
  const fake = fakeBrowserType(realisticState(), {
    storageStateError: new Error('storageState failed'),
    closeError: new Error('close failed'),
  })
  const mgr = new BrowserSessionManager({ vault, browserType: fake.browserType })

  const caught = await mgr
    .run(ALICE, async () => {
      throw boom
    })
    .then(
      () => null,
      (err) => err,
    )

  assert.equal(caught, boom)
  assert.deepEqual(fake.contexts[0].storageStateCalls, [{ indexedDB: true }])
  assert.equal(fake.browser.closed, true)
})

test('invalid timeout configuration is rejected', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  const { browserType } = fakeBrowserType(realisticState())
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => new BrowserSessionManager({ vault, browserType, taskTimeoutMs: bad }),
      /browser taskTimeoutMs must be positive/,
    )
    assert.throws(
      () => new BrowserSessionManager({ vault, browserType, cleanupTimeoutMs: bad }),
      /browser cleanupTimeoutMs must be positive/,
    )
  }
})

test('hung task is timed out and the profile lock is released for the next task', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  const fake = fakeBrowserType(realisticState())
  const mgr = new BrowserSessionManager({
    vault,
    browserType: fake.browserType,
    taskTimeoutMs: 50,
    cleanupTimeoutMs: 50,
  })

  const order = []
  const first = mgr.run(ALICE, () => new Promise(() => {}))
  const second = mgr.run(ALICE, async () => {
    order.push('second')
  })

  await assert.rejects(first, /browser task timed out after 50ms/)
  await second
  assert.deepEqual(order, ['second'])
  assert.equal(fake.browser.closed, true)
  assert.equal(mgr.queues.size, 0)
})

test('hanging state capture and browser close are bounded by the cleanup timeout', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)

  const hungCapture = fakeBrowserType(realisticState(), { hangStorageState: true })
  const mgrA = new BrowserSessionManager({ vault, browserType: hungCapture.browserType, cleanupTimeoutMs: 50 })
  await assert.rejects(
    mgrA.run(ALICE, async () => 'done'),
    /browser state capture timed out after 50ms/,
  )
  assert.equal(hungCapture.browser.closed, true)
  assert.equal(mgrA.queues.size, 0)

  const boom = new Error('callback exploded first')
  const hungBoth = fakeBrowserType(realisticState(), { hangStorageState: true, hangClose: true })
  const mgrB = new BrowserSessionManager({ vault, browserType: hungBoth.browserType, cleanupTimeoutMs: 50 })
  const caught = await mgrB
    .run(ALICE, async () => {
      throw boom
    })
    .then(
      () => null,
      (err) => err,
    )
  assert.equal(caught, boom)
  assert.equal(mgrB.queues.size, 0)

  const hungClose = fakeBrowserType(realisticState(), { hangClose: true })
  const mgrC = new BrowserSessionManager({ vault, browserType: hungClose.browserType, cleanupTimeoutMs: 50 })
  await assert.rejects(
    mgrC.run(ALICE, async () => 'done'),
    /browser close timed out after 50ms/,
  )
  assert.equal(mgrC.queues.size, 0)
})

test('non-function tasks are rejected', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  const mgr = new BrowserSessionManager({ vault, browserType: fakeBrowserType({}).browserType })
  assert.throws(() => mgr.run(ALICE, 'not-a-function'), TypeError)
})

function fakeCheckManager() {
  const storage = new Map()
  const calls = []
  const pages = []
  const manager = {
    async run(identity, task) {
      calls.push(identity)
      const page = {
        gotoCalls: [],
        async goto(url, opts) {
          page.gotoCalls.push([url, opts])
        },
        async evaluate(fn) {
          const localStorage = {
            getItem: (k) => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v)),
          }
          return new Function('localStorage', `return (${fn.toString()})()`)(localStorage)
        },
        async title() {
          return 'Example Domain'
        },
      }
      pages.push(page)
      return task({ browser: {}, context: {}, page, profileId: 'pid-1' })
    },
  }
  return { manager, calls, pages, storage }
}

test('persistence check drives the page and returns an increasing counter', async () => {
  const { manager, calls, pages } = fakeCheckManager()

  const first = await runBrowserPersistenceCheck(manager, '  owner-1  ')
  const second = await runBrowserPersistenceCheck(manager, 'owner-1')

  assert.deepEqual(first, { count: 1, title: 'Example Domain' })
  assert.deepEqual(second, { count: 2, title: 'Example Domain' })
  const expectedIdentity = { userId: 'owner-1', service: 'sangi-browser-check', account: 'default' }
  assert.deepEqual(calls, [expectedIdentity, expectedIdentity])
  for (const page of pages) {
    assert.deepEqual(page.gotoCalls, [
      ['https://example.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 }],
    ])
  }
})

test('persistence check rejects invalid manager and userId', async () => {
  const { manager } = fakeCheckManager()
  await assert.rejects(runBrowserPersistenceCheck(null, 'u'), /manager\.run/)
  await assert.rejects(runBrowserPersistenceCheck({}, 'u'), /manager\.run/)
  await assert.rejects(runBrowserPersistenceCheck(manager, '   '), /nonempty string/)
  await assert.rejects(runBrowserPersistenceCheck(manager, 42), /nonempty string/)
})

function fakeAgentPage() {
  const calls = { defaultTimeout: [], navTimeout: [], goto: [] }
  return {
    calls,
    setDefaultTimeout(ms) {
      calls.defaultTimeout.push(ms)
    },
    setDefaultNavigationTimeout(ms) {
      calls.navTimeout.push(ms)
    },
    async goto(url) {
      calls.goto.push(url)
    },
    locator() {
      return {
        async textContent() {
          return 'Hello World'
        },
      }
    },
  }
}

function fakeAgentManager(page) {
  const calls = []
  return {
    calls,
    async run(identity, task) {
      calls.push(identity)
      return task({ page, context: {}, browser: {} })
    },
  }
}

async function sessionFileFor(t, mapping) {
  const dir = await scratchDir(t)
  const sessionFile = join(dir, 'wa-sessions.json')
  await writeFile(sessionFile, JSON.stringify(mapping))
  return sessionFile
}

const DIRECT_JID = '923111222333@s.whatsapp.net'
const GROUP_JID = '120363000000000000@g.us'
const SESSION_MAP = { [DIRECT_JID]: 'ses-direct-1', [GROUP_JID]: 'ses-group-1' }

test('resolveBrowserUser maps a session back to its direct chat', async (t) => {
  const sessionFile = await sessionFileFor(t, SESSION_MAP)
  assert.equal(await resolveBrowserUser(sessionFile, 'ses-direct-1'), DIRECT_JID)
})

test('resolveBrowserUser rejects unknown, group and missing sessions', async (t) => {
  const sessionFile = await sessionFileFor(t, SESSION_MAP)
  await assert.rejects(resolveBrowserUser(sessionFile, 'ses-unknown'), /No WhatsApp conversation/)
  await assert.rejects(resolveBrowserUser(sessionFile, 'ses-group-1'), /only available in direct chats/)
  await assert.rejects(resolveBrowserUser(sessionFile, ''), /session ID is required/)
  await assert.rejects(resolveBrowserUser(sessionFile, 42), /session ID is required/)
})

test('runAgentBrowser resolves identity, runs code on the page and returns JSON text', async (t) => {
  const sessionFile = await sessionFileFor(t, SESSION_MAP)
  const page = fakeAgentPage()
  const mgr = fakeAgentManager(page)

  const result = await runAgentBrowser({
    manager: mgr,
    sessionFile,
    sessionId: 'ses-direct-1',
    code: "await page.goto('https://example.com/'); const t = await page.locator('h1').textContent(); return { title: t }",
  })

  assert.deepEqual(mgr.calls, [{ userId: DIRECT_JID, service: 'web', account: 'default' }])
  assert.equal(result, '{"title":"Hello World"}')
  assert.deepEqual(page.calls.goto, ['https://example.com/'])
  assert.deepEqual(page.calls.defaultTimeout, [15_000])
  assert.deepEqual(page.calls.navTimeout, [45_000])
})

test('runAgentBrowser rejects invalid manager, blank or oversized code and bad sessions', async (t) => {
  const sessionFile = await sessionFileFor(t, SESSION_MAP)
  const mgr = fakeAgentManager(fakeAgentPage())
  await assert.rejects(
    runAgentBrowser({ manager: null, sessionFile, sessionId: 'ses-direct-1', code: 'return 1' }),
    /manager\.run/,
  )
  await assert.rejects(
    runAgentBrowser({ manager: mgr, sessionFile, sessionId: 'ses-direct-1', code: '   ' }),
    /browser code is required/,
  )
  await assert.rejects(
    runAgentBrowser({ manager: mgr, sessionFile, sessionId: 'ses-direct-1', code: 42 }),
    /browser code is required/,
  )
  await assert.rejects(
    runAgentBrowser({ manager: mgr, sessionFile, sessionId: 'ses-direct-1', code: 'x'.repeat(20_001) }),
    /exceeds 20000/,
  )
  await assert.rejects(
    runAgentBrowser({ manager: mgr, sessionFile, sessionId: 'ses-unknown', code: 'return 1' }),
    /No WhatsApp conversation/,
  )
  await assert.rejects(
    runAgentBrowser({ manager: mgr, sessionFile, sessionId: 'ses-group-1', code: 'return 1' }),
    /direct chats/,
  )
})

test('runAgentBrowser truncates oversized output and keeps console silent', async (t) => {
  const sessionFile = await sessionFileFor(t, SESSION_MAP)
  const mgr = fakeAgentManager(fakeAgentPage())

  const big = await runAgentBrowser({
    manager: mgr,
    sessionFile,
    sessionId: 'ses-direct-1',
    code: "return 'x'.repeat(25000)",
  })
  assert.equal(big.length, 20_012)
  assert.ok(big.endsWith('\n[truncated]'))

  const quiet = await runAgentBrowser({
    manager: mgr,
    sessionFile,
    sessionId: 'ses-direct-1',
    code: "console.log('noise'); console.error('warn'); return 'done'",
  })
  assert.equal(quiet, 'done')
})

test('same-profile tasks serialize while different profiles overlap', async (t) => {
  const dir = await scratchDir(t)
  const vault = makeVault(dir)
  const fake = fakeBrowserType(realisticState())
  const mgr = new BrowserSessionManager({ vault, browserType: fake.browserType })

  const bob = { ...ALICE, userId: 'bob-02' }
  const order = []
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })

  const first = mgr.run(ALICE, async () => {
    order.push('a-start')
    await gate
    order.push('a-end')
  })
  const second = mgr.run(ALICE, async () => {
    order.push('b')
  })
  const other = mgr.run(bob, async () => {
    order.push('other')
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  release()
  await Promise.all([first, second, other])

  assert.deepEqual(order, ['a-start', 'other', 'a-end', 'b'])
  assert.equal(mgr.queues.size, 0)
})
