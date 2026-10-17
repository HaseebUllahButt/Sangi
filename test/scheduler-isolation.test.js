import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,symlink,access} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const root=await mkdtemp(join(tmpdir(),'sangi-private-schedules-'))
const alice='923000000001',bob='923000000002'
process.env.CREDS_DIR=join(root,'controller')
process.env.TENANT_DIR=join(root,'users')
process.env.ALLOWED_NUMBERS=`${alice},${bob}`
process.env.ADMIN_NUMBER=alice
const {DIRS}=await import('../src/config.js')
DIRS.taskQueue=join(root,'legacy-queue')
const {prepareTenant}=await import('../src/isolation/tenants.js')
const {startScheduler,noteUserMessage}=await import('../src/scheduler.js')
const a=await prepareTenant(alice,`${alice}@s.whatsapp.net`),b=await prepareTenant(bob,`${bob}@s.whatsapp.net`)
const sent=[]
const sock={sendMessage:async(jid,body)=>{sent.push({jid,...body});return{key:{id:`schedule-${sent.length}`}}}}
const exists=path=>access(path).then(()=>true).catch(()=>false)
const until=async check=>{const limit=Date.now()+3000;while(!await check()){if(Date.now()>limit)assert.fail('private schedule did not settle');await new Promise(resolve=>setTimeout(resolve,10))}}

test('private queue identity overrides forged ownership and identical filenames do not cross users',async()=>{
 const name='task-identical-name.json'
 const af=join(a.root,'task-queue',name),bf=join(b.root,'task-queue',name)
 await writeFile(af,JSON.stringify({at:'+0',action:'send',text:'alice schedule',owner:bob,scope:`${bob}@s.whatsapp.net`}))
 await writeFile(bf,JSON.stringify({at:'+0',action:'send',text:'bob schedule',owner:alice}))
 const outside=join(root,'host-only.json')
 await writeFile(outside,JSON.stringify({at:'+0',action:'send',text:'host secret must never be sent'}))
 const escape=join(a.root,'task-queue','task-escape.json')
 await symlink(outside,escape)
 noteUserMessage(`${bob}@s.whatsapp.net`)
 await startScheduler(sock)
 await until(async()=>!await exists(af)&&!await exists(bf)&&!await exists(escape))
 assert.deepEqual(sent.filter(m=>m.text==='alice schedule').map(m=>m.jid),[`${alice}@s.whatsapp.net`])
 assert.deepEqual(sent.filter(m=>m.text==='bob schedule').map(m=>m.jid),[`${bob}@s.whatsapp.net`])
 assert.ok(!sent.some(m=>m.text.includes('host secret')))
 assert.ok(sent.some(m=>m.jid===`${alice}@s.whatsapp.net`&&m.text.includes("didn't go through")))
})
