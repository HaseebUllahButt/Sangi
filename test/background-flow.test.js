import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const root=await mkdtemp(join(tmpdir(),'sangi-background-flow-'))
const owner='923001234567'
process.env.CREDS_DIR=join(root,'controller-creds')
process.env.WORKSPACE_DIR=join(root,'outputs')
process.env.ALLOWED_NUMBERS=owner
process.env.ADMIN_NUMBER=owner
process.env.BRAIN_MODEL='test/background'
process.env.BRAIN_FALLBACK_MODELS=''
const requests=[], titles=new Map()
let id=0, held=null, backend
const unixCall=(path,input,target=backend)=>new Promise((resolve,reject)=>{
 const body=JSON.stringify(input)
 const req=http.request({socketPath:join(target.root,'ipc','jobs.sock'),path,method:'POST',headers:{'content-length':Buffer.byteLength(body)}},res=>{
  let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,...JSON.parse(text)}))
 });req.on('error',reject);req.end(body)
})
const server=http.createServer(async(req,res)=>{
 let raw='';for await(const chunk of req)raw+=chunk
 const input=raw?JSON.parse(raw):{}
 const reply=value=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(value))}
 if(req.url==='/session'){const sid=`session-${++id}`;titles.set(sid,input.title);return reply({id:sid})}
 if(req.url==='/mcp')return reply({})
 if(req.method==='GET')return reply([])
 if(req.url.endsWith('/abort'))return reply(true)
 requests.push({path:req.url,...input})
 const sid=req.url.split('/')[2]
 if(input.agent==='worker'){
  const jobId=titles.get(sid).split('::job-')[1]
  const output=join(backend.workspace,'jobs',jobId)
  await mkdir(output,{recursive:true});await writeFile(join(output,'report.txt'),'verified report')
  held=()=>reply({info:{finish:'stop'},parts:[{type:'text',text:'Your report is ready.'}]})
  return
 }
 if(input.parts.some(p=>p.text==='make my report')){
  const accepted=await unixCall('/background',{sessionID:sid,action:'start',kind:'files',task:'Make the requested report'})
  assert.equal(accepted.status,200)
  return reply({info:{finish:'stop'},parts:[{type:'text',text:'The report is running in the background.'}]})
 }
 reply({info:{finish:'stop'},parts:[{type:'text',text:'Still here.'}]})
})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
process.env.OPENCODE_URL=`http://127.0.0.1:${server.address().port}`
const {DIRS,FILES}=await import('../src/config.js')
DIRS.logs=join(root,'logs');DIRS.outbox=join(root,'outbox')
FILES.incomingLog=join(DIRS.logs,'incoming.jsonl');FILES.lastMessage=join(DIRS.logs,'last-message.json')
backend={id:'private-a',owner,dispatch:true,isolated:false,root:join(root,'tenant-a'),workspace:join(root,'tenant-a','workspace'),sessionFile:join(root,'tenant-a','creds','wa-sessions.json'),baseURL:process.env.OPENCODE_URL}
for(const path of [join(backend.root,'ipc'),backend.workspace,DIRS.creds])await mkdir(path,{recursive:true})
const {createWorkManager}=await import('../src/work.js')
const {setSocket}=await import('../src/context.js')
const {attach}=await import('../src/handler.js')
const jobs=createWorkManager({root:join(root,'job-journal'),authorize:async()=>true})
const sent=[]
const sock={ev:new EventEmitter(),sendMessage:async(jid,content)=>{sent.push({jid,...content});return{key:{id:`reply-${sent.length}`}}},sendPresenceUpdate:async()=>{},readMessages:async()=>{}}
setSocket(sock);attach(sock,{tenantProvider:async()=>backend,jobs})
after(async()=>{setSocket(null);backend.broker?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))})
let messageId=0
const receive=text=>sock.ev.emit('messages.upsert',{type:'notify',messages:[{key:{id:`in-${++messageId}`,remoteJid:`${owner}@s.whatsapp.net`,senderPn:owner},message:{conversation:text}}]})
const until=async check=>{const limit=Date.now()+5000;while(!await check()){if(Date.now()>limit)assert.fail('background flow did not settle');await new Promise(r=>setTimeout(r,10))}}

test('a real dispatch leaves the chat available and sends the completed worker result and attachment to its requester',async()=>{
 receive('make my report')
 await until(()=>held&&sent.some(m=>m.text?.includes('running in the background')))
 const [job]=await jobs.list(owner,`${owner}@s.whatsapp.net`)
 assert.equal(job.state,'running')
 receive('hello while you work')
 await until(()=>sent.some(m=>m.text==='Still here.'))
 assert.equal((await jobs.list(owner,`${owner}@s.whatsapp.net`))[0].state,'running')
 const chatPaths=requests.filter(r=>r.agent==='chat').map(r=>r.path)
 const workerPath=requests.find(r=>r.agent==='worker').path
 assert.equal(chatPaths[0],chatPaths[1])
 assert.notEqual(workerPath,chatPaths[0])
 held()
 await until(()=>sent.some(m=>m.document?.toString()==='verified report'))
 assert.ok(sent.some(m=>m.text==='Your report is ready.'))
 assert.ok(sent.every(m=>m.jid===`${owner}@s.whatsapp.net`))
 assert.deepEqual(await jobs.list('another-user',`${owner}@s.whatsapp.net`),[])
})

test('the execution gate allows only dispatch in chat and blocks recursive worker dispatch',async()=>{
 const sid='test-active-chat'
 backend.bindings.set(sid,{scope:`${owner}@s.whatsapp.net`,signal:new AbortController().signal})
 assert.equal((await unixCall('/tool-check',{sessionID:sid,tool:'bash'})).allowed,false)
 assert.equal((await unixCall('/tool-check',{sessionID:sid,tool:'background'})).allowed,true)
 backend.workers.add('test-worker')
 assert.equal((await unixCall('/tool-check',{sessionID:'test-worker',tool:'bash'})).allowed,true)
 assert.equal((await unixCall('/tool-check',{sessionID:'test-worker',tool:'background'})).allowed,false)
 assert.equal((await unixCall('/tool-check',{sessionID:'unknown',tool:'bash'})).allowed,false)
 backend.bindings.delete(sid);backend.workers.delete('test-worker')
})

test('dispatch cannot forge owner, role, original attachments, or destination',async()=>{
 const {bindBackground}=await import('../src/isolation/broker.js')
 const privateTenant={owner,id:'private-binding-proof',root:join(root,'binding-proof')}
 await mkdir(join(privateTenant.root,'ipc'),{recursive:true})
 let accepted
 const signal=new AbortController()
 await bindBackground(privateTenant,'live-sid',{scope:'real-scope',jid:'real-destination',role:'verified',parts:[{type:'text',text:'trusted original input'}],signal:signal.signal},{start:async input=>{accepted=input;return{id:'confirmed',state:'queued'}}})
 try{
  const result=await unixCall('/background',{sessionID:'live-sid',action:'start',task:'permitted work',owner:'victim',scope:'victim-chat',role:'admin',jid:'victim-chat',parts:[]},privateTenant)
  assert.equal(result.status,200)
  assert.equal(accepted.owner,owner);assert.equal(accepted.scope,'real-scope')
  assert.equal(accepted.request.jid,'real-destination');assert.equal(accepted.request.role,'verified')
  assert.equal(accepted.request.parts[0].text,'trusted original input')
  assert.equal((await unixCall('/background',{sessionID:'unknown',action:'start',task:'forged'},privateTenant)).status,403)
  signal.abort()
  assert.equal((await unixCall('/background',{sessionID:'live-sid',action:'start',task:'too late'},privateTenant)).status,403)
 }finally{privateTenant.broker.closeAllConnections();await new Promise(resolve=>privateTenant.broker.close(resolve))}
})
