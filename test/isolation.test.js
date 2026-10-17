import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, symlink } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'

const execute = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), 'sangi-isolation-'))
process.env.TENANT_DIR = join(root, 'tenants')
const { prepareTenant, namespaceArgs, tenantEnvironment, tenantKey, hostPath, exportFile, readPrivateJson, privateDirectory } = await import('../src/isolation/tenants.js')
const { publicAddress, publicTarget } = await import('../src/isolation/egress.js')

test('tenant identities separate private and group work and reject unresolved senders', () => {
  assert.equal(tenantKey('923001234567', '923001234567@s.whatsapp.net'), tenantKey('923001234567', '1234@lid'))
  assert.notEqual(tenantKey('923001234567'), tenantKey('923001234568'))
  assert.notEqual(tenantKey('923001234567'), tenantKey('923001234567', '123@g.us'))
  assert.notEqual(tenantKey('923001234567', '123@g.us'), tenantKey('923001234568', '123@g.us'))
  assert.throws(() => tenantKey(''), /resolved/)
})

test('the worker environment does not inherit host credentials or privileged sockets', async () => {
  const tenant = await prepareTenant('923001234567')
  process.env.SSH_AUTH_SOCK = '/tmp/host-agent.sock'
  process.env.OPERATORS_PRIVATE_TOKEN = 'must-not-inherit'
  const env = await tenantEnvironment(tenant)
  assert.equal(env.SSH_AUTH_SOCK, undefined)
  assert.equal(env.OPERATORS_PRIVATE_TOKEN, undefined)
  assert.equal(env.BROWSER_ENGINE, 'chromium')
  assert.equal(env.HOME, '/home/agent')
})

test('output paths reject parent traversal, sibling workspaces, and escaping symlinks', async () => {
  const a = await prepareTenant('923001234567'), b = await prepareTenant('923001234568')
  await writeFile(join(a.workspace, 'own.pdf'), 'own')
  await writeFile(join(b.workspace, 'private.pdf'), 'private')
  await symlink(join(b.workspace, 'private.pdf'), join(a.workspace, 'escape.pdf'))
  assert.equal(await hostPath(a, '/app/workspace/own.pdf'), join(a.workspace, 'own.pdf'))
  await assert.rejects(hostPath(a, '/app/workspace/../creds/private.pdf'))
  await assert.rejects(hostPath(a, '/app/workspace/escape.pdf'))
  await assert.rejects(hostPath(a, join(b.workspace, 'private.pdf')))
})

test('network policy rejects private, loopback, mapped, metadata and rebinding destinations', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.2', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1', '2001:db8::1', '2001::1', '2002::1', '3fff::1']) assert.equal(publicAddress(address), false, address)
  assert.equal(publicAddress('1.1.1.1'), true)
  assert.equal(publicAddress('2606:4700:4700::1111'), true)
  await assert.rejects(publicTarget('example.test', 443, async () => [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }]), /Private/)
  await assert.rejects(publicTarget('1.1.1.1', 22), /port/)
})

test('host state reads and directory creation reject symlink escapes, and delivery uses an immutable snapshot', async () => {
  const a=await prepareTenant('923001234570'),b=await prepareTenant('923001234571')
  await writeFile(join(b.creds,'knowledge.json'),JSON.stringify({secret:'another user'}))
  await symlink(join(b.creds,'knowledge.json'),join(a.creds,'knowledge.json'))
  assert.deepEqual(await readPrivateJson(a.creds,'knowledge.json',{}),{})
  await symlink(b.workspace,join(a.workspace,'escape'))
  await assert.rejects(privateDirectory(a,join(a.workspace,'escape','new-folder')))
  await privateDirectory(a,join(a.workspace,'jobs','valid'))
  const path=join(a.workspace,'report.txt');await writeFile(path,'original bytes')
  const snapshot=await exportFile(a,{path,name:'report.txt'})
  await writeFile(path,'changed after validation')
  assert.equal(await readFile(snapshot.path,'utf8'),'original bytes')
  await assert.rejects(exportFile(a,{path:join(b.creds,'knowledge.json')}),/escaped/)
})

test('the actual tool plugin checks its private broker inside the namespace', async t => {
  if(process.platform!=='linux')return t.skip('Linux namespace test')
  try {await execute('bwrap',['--version'])}catch{return t.skip('bubblewrap is not installed')}
  const tenant=await prepareTenant('923001234572')
  await writeFile(join(tenant.root,'private','opencode.json'),'{}')
  const {bindBackground}=await import('../src/isolation/broker.js')
  await bindBackground(tenant,'foreground',{signal:new AbortController().signal}, {})
  tenant.workers.add('worker')
  const code=`import {PrivateRuntime} from '/app/.opencode/plugins/private-runtime.js';
    const hook=(await PrivateRuntime())['tool.execute.before'];const check=async(sessionID,tool)=>{try{await hook({sessionID,tool});return true}catch{return false}};
    console.log(JSON.stringify({chat:await check('foreground','bash'),dispatch:await check('foreground','background'),worker:await check('worker','bash'),nested:await check('worker','background'),unknown:await check('forged','bash')}))`
  try {
    const result=await execute('bwrap',namespaceArgs(tenant,'/usr/bin/true',['/usr/bin/node','--input-type=module','-e',code]),{env:await tenantEnvironment(tenant),timeout:10000})
    assert.deepEqual(JSON.parse(result.stdout),{chat:false,dispatch:true,worker:true,nested:false,unknown:false})
  }finally{tenant.broker.closeAllConnections();await new Promise(resolve=>tenant.broker.close(resolve))}
})

test('real namespaces hide host files, other users, environment, processes and localhost services', async t => {
  if (process.platform !== 'linux') return t.skip('Linux namespace test')
  try { await execute('bwrap', ['--version']) } catch { return t.skip('bubblewrap is not installed') }
  const a = await prepareTenant('923001234567'), b = await prepareTenant('923001234568')
  await writeFile(join(a.root, 'private', 'opencode.json'), '{}')
  await writeFile(join(b.workspace, 'secret.txt'), 'other user secret')
  const host = net.createServer(socket => socket.end('host secret'))
  await new Promise(resolve => host.listen(0, '127.0.0.1', resolve))
  const port = host.address().port
  const script = `
    import fs from 'node:fs/promises'; import net from 'node:net';
    const blocked = async p => { try { await fs.readFile(p); return false } catch { return true } };
    await fs.writeFile('/app/workspace/proof.txt', 'private sandbox works');
    const networkBlocked = await new Promise(resolve => { const s=net.connect(${port},'127.0.0.1'); s.on('connect',()=>{s.destroy();resolve(false)}); s.on('error',()=>resolve(true)); });
    let codeReadOnly=false; try { await fs.writeFile('/app/src/config.js','unsafe') } catch { codeReadOnly=true }
    console.log(JSON.stringify({ own: await fs.readFile('/app/workspace/proof.txt','utf8'),
      other: await blocked(${JSON.stringify(join(b.workspace, 'secret.txt'))}),
      host: await blocked(${JSON.stringify(join(process.cwd(), '.env'))}),
      process: await blocked('/proc/${process.pid}/environ'), socket: await blocked('/var/run/docker.sock'),
      env: process.env.OPERATORS_PRIVATE_TOKEN === undefined, networkBlocked, codeReadOnly }));
  `
  try {
    const args = namespaceArgs(a, '/usr/bin/true', ['/usr/bin/node', '--input-type=module', '-e', script])
    const result = await execute('bwrap', args, { env: await tenantEnvironment(a), timeout: 10_000 })
    const proof = JSON.parse(result.stdout.trim())
    assert.equal(proof.own, 'private sandbox works')
    for (const key of ['other', 'host', 'process', 'socket', 'env', 'networkBlocked', 'codeReadOnly']) assert.equal(proof[key], true, key)
    assert.equal(await readFile(join(a.workspace, 'proof.txt'), 'utf8'), 'private sandbox works')
  } finally { await new Promise(resolve => host.close(resolve)) }
})
