import { createHash, randomBytes } from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readFile, writeFile, realpath, stat, copyFile, cp, chmod, unlink, open, readlink, readdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, relative, resolve, basename, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { ROOT, DIRS } from '../config.js'
import { writeJson, readJson } from '../store.js'
import { requestBackend } from './transport.js'
import { startEgress } from './egress.js'

const execute = promisify(execFile)
const running = new Map()
const starting = new Map()
const TENANTS = process.env.TENANT_DIR || join(ROOT, 'runtime', 'users')
const exists = path => stat(path).then(() => true).catch(() => false)
export const tenantKey = (owner, chatId = '') => {
  if (!/^\d{6,20}$/.test(String(owner))) throw new Error('A resolved verified requester is required for isolated execution')
  const scope = String(chatId).split('::')[0]
  return createHash('sha256').update(`${owner}:${scope.endsWith('@g.us') ? scope : 'private'}`).digest('hex').slice(0, 24)
}

export async function prepareTenant(owner, chatId = '') {
  const id = tenantKey(owner, chatId)
  const root = join(TENANTS, id)
  for (const dir of ['', 'home', 'workspace', 'downloads', 'creds', 'task-queue', 'ipc', 'private']) {
    await mkdir(join(root, dir), { recursive: true, mode: 0o700 })
  }
  await chmod(root, 0o700)
  const tenant = { id, owner, chatId: String(chatId).split('::')[0], root, isolated: true,
    workspace: join(root, 'workspace'), downloads: join(root, 'downloads'), creds: join(root, 'creds'),
    sessionFile: join(root, 'private', 'wa-sessions.json'), socketPath: join(root, 'ipc', 'brain.sock'),
    group: String(chatId).split('::')[0].endsWith('@g.us'), bindings: new Map() }
  await writeJson(join(root, 'private', 'identity.json'), { id, owner, chatId: tenant.chatId, group: tenant.group })
  return tenant
}

export function namespaceArgs(tenant, binary, command = ['/opt/node', '/app/src/isolation/entry.js']) {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/run', '--dir', '/etc',
    '--ro-bind', '/etc/ssl/certs', '/etc/ssl/certs',
    '--dir', '/app', '--ro-bind', join(ROOT, 'src'), '/app/src',
    '--ro-bind', join(ROOT, 'scripts'), '/app/scripts',
    '--ro-bind', join(ROOT, 'node_modules'), '/app/node_modules',
    '--ro-bind', join(ROOT, 'package.json'), '/app/package.json',
    '--ro-bind', join(ROOT, 'AGENTS.md'), '/app/AGENTS.md',
    '--dir', '/app/.opencode', '--ro-bind', join(ROOT, '.opencode/tools'), '/app/.opencode/tools',
    '--ro-bind', join(ROOT, '.opencode/plugins'), '/app/.opencode/plugins',
    '--ro-bind', join(tenant.root, 'private', 'opencode.json'), '/app/opencode.json',
    '--dir', '/opt', '--ro-bind', binary, '/opt/opencode', '--ro-bind', process.execPath, '/opt/node',
    '--bind', join(tenant.root, 'home'), '/home/agent',
    '--bind', tenant.workspace, '/app/workspace', '--bind', tenant.downloads, '/app/downloads',
    '--bind', tenant.creds, '/app/creds', '--bind', join(tenant.root, 'task-queue'), '/app/task-queue',
    '--bind', join(tenant.root, 'ipc'), '/run/sangi', '--chdir', '/app']
  return [...args, '--', ...command]
}

export async function engineBinary() {
  const candidates = process.env.OPENCODE_EXECUTABLE ? [process.env.OPENCODE_EXECUTABLE] : [join(homedir(), '.opencode', 'bin', 'opencode')]
  if (!process.env.OPENCODE_EXECUTABLE) {
    const cli = await execute('which', ['opencode']).then(r => r.stdout.trim()).catch(() => '')
    if (cli) candidates.push(cli)
    const global = await execute('npm', ['root', '-g']).then(r => r.stdout.trim()).catch(() => '')
    for (const root of [join(global, 'opencode-ai', 'node_modules'), global].filter(Boolean)) {
      for (const name of await readdir(root).catch(() => [])) {
        if (name.startsWith(`opencode-linux-${process.arch === 'x64' ? 'x64' : process.arch}`)) candidates.push(join(root, name, 'bin', 'opencode'))
      }
    }
  }
  for (const candidate of candidates) {
    const path = await realpath(candidate).catch(() => '')
    if (!path) continue
    const handle = await open(path, 'r').catch(() => null)
    if (!handle) continue
    try {
      const header = Buffer.alloc(4); await handle.read(header, 0, 4, 0)
      if (header.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return path
    } finally { await handle.close() }
  }
  throw new Error('A native Linux OpenCode executable is required. Set OPENCODE_EXECUTABLE to the installed binary')
}

export async function tenantEnvironment(tenant) {
  const keyFile = join(tenant.root, 'private', 'browser.key')
  let key = await readFile(keyFile, 'utf8').catch(() => '')
  if (!key) { key = randomBytes(32).toString('base64'); await writeFile(keyFile, key, { mode: 0o600 }) }
  // An allowlist is deliberate: no WhatsApp auth, host browser profile,
  // provider accounts, SSH agent, Docker/Helm sockets, or owner environment.
  return {
    PATH: '/opt:/home/agent/.local/bin:/usr/local/bin:/usr/bin:/bin', HOME: '/home/agent', USER: 'agent', LANG: 'C.UTF-8',
    HTTP_PROXY: 'http://127.0.0.1:3128', HTTPS_PROXY: 'http://127.0.0.1:3128',
    http_proxy: 'http://127.0.0.1:3128', https_proxy: 'http://127.0.0.1:3128',
    NO_PROXY: 'localhost,127.0.0.1,::1', NODE_USE_ENV_PROXY: '1',
    CREDS_DIR: '/app/creds', WORKSPACE_DIR: '/app/workspace',
    BROWSER_STATE_KEY: key, BROWSER_STATE_DIR: '/home/agent/browser-state', BROWSER_ENGINE: 'chromium',
    SANGI_ISOLATED: '1', SANGI_GROUP_SESSION: tenant.group ? '1' : '0',
    SANGI_BROWSER_USER: tenant.id,
    OPENCODE_URL: 'http://127.0.0.1:4096', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    XDG_CONFIG_HOME: '/home/agent/.config', XDG_CACHE_HOME: '/home/agent/.cache', XDG_DATA_HOME: '/home/agent/.local/share',
  }
}

async function configure(tenant) {
  const config = await readJson(join(ROOT, 'opencode.json'), {})
  // Never copy global MCP registrations or environment interpolation. Only
  // model IDs and the repository's explicit permissions enter a tenant.
  const safe = {
    model: config.model, small_model: config.small_model, permission: config.permission,
    agent: {
      chat: { description: 'Conversation and background dispatch', mode: 'primary',
        permission: {} },
      worker: { description: 'Execute one authorized background task', mode: 'primary',
        permission: {} },
    },
    mcp: {},
  }
  if (!tenant.group) {
    const seed = join(tenant.root, 'private', 'legacy-accounts-seeded.json')
    if (!await exists(seed)) {
      const registry = await readJson(join(DIRS.creds, 'portal-users.json'), {})
      const own = registry[tenant.owner]
      if (own) {
        const source = join(DIRS.creds, 'portal-mcp', tenant.owner)
        const target = join(tenant.creds, 'portal-mcp', tenant.owner)
        if (await exists(source) && !await exists(target)) await cp(source, target, { recursive: true, dereference: false })
        await writeJson(join(tenant.creds, 'portal-users.json'), { [tenant.owner]: own })
      }
      await writeJson(seed, { migrated: true })
    }
    const own = (await readPrivateJson(tenant.creds, 'portal-users.json', {}))[tenant.owner]
    if (own) {
      safe.mcp[own.server] = { type: 'local', command: ['uvx', 'portal-mcp', 'serve'], enabled: true,
        environment: { PORTAL_URL: 'https://portal.example.edu', XDG_CACHE_HOME: `/app/creds/portal-mcp/${tenant.owner}` } }
    }
  }
  await writeJson(join(tenant.root, 'private', 'opencode.json'), safe)
}

export async function ensureTenant(owner, chatId = '') {
  const id = tenantKey(owner, chatId)
  if (running.has(id)) return running.get(id)
  if (starting.has(id)) return starting.get(id)
  const ready = (async () => {
    if (process.platform !== 'linux') throw new Error('Isolated execution requires Linux user namespaces and bubblewrap; host execution is disabled')
    const [major, minor] = process.versions.node.split('.').map(Number)
    if (!((major === 22 && minor >= 21) || (major === 24 && minor >= 5) || major > 24)) throw new Error('Private execution requires Node.js 22.21+ or 24.5+ for outbound proxy support')
    const tenant = await prepareTenant(owner, chatId)
    await configure(tenant)
    for (const name of ['brain.sock', 'egress.sock', 'jobs.sock']) await unlink(join(tenant.root, 'ipc', name)).catch(() => {})
    const env = await tenantEnvironment(tenant)
    const args = namespaceArgs(tenant, await engineBinary())
    const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright')
    if (await exists(browserCache)) { args.splice(args.indexOf('--'), 0, '--ro-bind', browserCache, '/opt/browsers'); env.PLAYWRIGHT_BROWSERS_PATH = '/opt/browsers' }
    const uvx = join(homedir(), '.local', 'bin', 'uvx')
    if (await exists(uvx)) args.splice(args.indexOf('--'), 0, '--ro-bind', await realpath(uvx), '/opt/uvx')
    const log = await open(join(tenant.root, 'private', 'engine.log'), 'a', 0o600)
    const egress = await startEgress(join(tenant.root, 'ipc', 'egress.sock'))
    const child = spawn('bwrap', args, { env, stdio: ['ignore', log.fd, log.fd] })
    await log.close()
    tenant.child = child; tenant.egress = egress
    let failure = null
    child.once('error', error => { failure = error })
    child.once('exit', () => { failure ||= new Error('The isolated engine exited'); running.delete(id); tenant.broker?.close(); egress.close() })
    try {
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline) {
        if (failure) throw failure
        const health = await requestBackend(tenant, 'http://engine/global/health', { timeoutMs: 1000 }).catch(() => null)
        if (health?.ok) { running.set(id, tenant); return tenant }
        await new Promise(resolve => setTimeout(resolve, 200))
      }
      throw new Error('The isolated engine did not become ready')
    } catch (error) { child.kill('SIGTERM'); egress.close(); throw error }
  })().catch(error => { error.kind = 'isolation'; throw error }).finally(() => starting.delete(id))
  starting.set(id, ready)
  return ready
}

export async function importParts(tenant, parts) {
  const replacements = new Map()
  const copied = []
  for (const part of parts) {
    if (part.type !== 'file' || !part.url?.startsWith('file://')) { copied.push({ ...part }); continue }
    const source = await realpath(new URL(part.url))
    const allowed = [DIRS.downloads, tenant.workspace, tenant.downloads]
    if (!allowed.some(root => inside(root, source))) throw new Error('Input attachment is outside the requester workspace')
    if (inside(tenant.workspace, source) || inside(tenant.downloads, source)) {
      const path = await agentPath(tenant, source)
      copied.push({ ...part, url: `file://${path}` }); replacements.set(source, path); continue
    }
    const name = `${randomBytes(8).toString('hex')}-${basename(source)}`
    await copyFile(source, join(tenant.downloads, name))
    const path = `/app/downloads/${name}`
    copied.push({ ...part, url: `file://${path}` }); replacements.set(source, path)
  }
  return copied.map(part => part.type === 'text' ? { ...part, text: [...replacements].reduce((text, [from, to]) => text.replaceAll(from, to), part.text) } : part)
}
export function inside(root, path) {
  const rel = relative(resolve(root), resolve(path))
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel))
}
// Never follow sandbox-controlled symlinks while reading state on the host.
export async function readPrivateJson(root, name, fallback) {
  let input
  try {
    if (!inside(root, join(root, name))) return fallback
    input = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const actual = await readlink(`/proc/self/fd/${input.fd}`), info = await input.stat()
    if (!inside(root, actual) || !info.isFile() || info.size > 2_000_000) return fallback
    return JSON.parse(await input.readFile('utf8'))
  } catch { return fallback } finally { await input?.close() }
}
// Pin each parent directory before creating the next component. A worker
// cannot redirect a controller mkdir into another user's tree by swapping links.
export async function privateDirectory(tenant, path) {
  if (!inside(tenant.workspace, path)) throw new Error('Output directory escaped the requester workspace')
  let parent = await open(tenant.workspace, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    for (const part of relative(tenant.workspace, path).split('/').filter(Boolean)) {
      const pinned = `/proc/self/fd/${parent.fd}/${part}`
      await mkdir(pinned, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
      const child = await open(pinned, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      await parent.close(); parent = child
      if (!inside(tenant.workspace, await readlink(`/proc/self/fd/${parent.fd}`))) throw new Error('Output directory escaped the requester workspace')
    }
  } finally { await parent.close() }
}
export async function hostPath(tenant, path) {
  const allowed = [['/app/workspace', tenant.workspace], ['/app/downloads', tenant.downloads]]
  for (const [agent, host] of allowed) {
    if (inside(agent, path)) {
      const candidate = await realpath(join(host, relative(agent, path)))
      if (inside(await realpath(host), candidate)) return candidate
    }
  }
  throw new Error('Output attachment is outside the requester workspace')
}
export async function agentPath(tenant, path) {
  for (const [agent, host] of [['/app/workspace', tenant.workspace], ['/app/downloads', tenant.downloads]]) {
    const real = await realpath(path)
    if (inside(await realpath(host), real)) return `${agent}/${relative(host, real).split('\\').join('/')}`
  }
  throw new Error('Path is outside the requester workspace')
}
// Delivery and retries must never reopen a mutable sandbox path. Snapshot an
// opened regular file into a controller-only spool. Check the opened file's
// identity, not just its pathname, so swapping a symlink cannot export host data.
export async function exportFile(tenant, file) {
  const input = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const actual = await readlink(`/proc/self/fd/${input.fd}`)
    if (![tenant.workspace, tenant.downloads].some(root => inside(root, actual))) throw new Error('Attachment escaped its requester workspace')
    const info = await input.stat()
    if (!info.isFile() || info.size > 512 * 1024 * 1024) throw new Error('Attachment is not a supported regular file')
    const spool = join(tenant.root, 'private', 'exports')
    await mkdir(spool, { recursive: true, mode: 0o700 })
    const path = join(spool, `${randomBytes(12).toString('hex')}-${basename(file.path)}`)
    await writeFile(path, await input.readFile(), { mode: 0o600, flag: 'wx' })
    return { ...file, path }
  } finally { await input.close() }
}
export function activeTenants() { return [...running.values()] }
export async function knownTenants() {
  const { readdir } = await import('node:fs/promises')
  const entries = await readdir(TENANTS, { withFileTypes: true }).catch(() => [])
  const known = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{24}$/.test(entry.name)) continue
    const identity = await readJson(join(TENANTS, entry.name, 'private', 'identity.json'), null)
    if (identity && tenantKey(identity.owner, identity.chatId) === entry.name) known.push({ ...identity, root: join(TENANTS, entry.name) })
  }
  return known
}
export async function stopTenants() {
  for (const tenant of running.values()) { tenant.child.kill('SIGTERM'); tenant.broker?.close(); tenant.egress.close() }
  running.clear()
}
