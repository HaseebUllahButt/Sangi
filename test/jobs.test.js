import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createJobManager } from '../src/jobs.js'
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { resolve, promise } }
const until = async check => { const limit=Date.now()+2000; while (!await check()) { if (Date.now()>limit) assert.fail('jobs did not settle'); await new Promise(resolve=>setTimeout(resolve,5)) } }
const fixture = async options => createJobManager({ root: await mkdtemp(join(tmpdir(), 'sangi-jobs-')), authorize: async()=>true, deliver: async()=>{}, ...options })
const start = (jobs, owner='alice', scope='chat', request={}) => jobs.start({ owner, scope, tenant: owner, request })

test('background work does not block accepting other work, and user/conversation visibility is isolated', async () => {
  const held=deferred(), sent=[]
  const jobs=await fixture({ run: async (job)=>{ if(job.owner==='alice') await held.promise; return {text:'verified result',files:[],images:[]} }, deliver: async job=>sent.push(job.owner) })
  const a=await start(jobs)
  await start(jobs,'bob')
  await until(()=>sent.includes('bob'))
  assert.equal((await jobs.list('alice','chat'))[0].id,a.id)
  assert.deepEqual(await jobs.list('alice','other-chat'),[])
  assert.deepEqual(await jobs.list('mallory','chat'),[])
  await assert.rejects(jobs.cancel('bob','chat',a.id),/not available/)
  held.resolve(); await until(()=>sent.includes('alice'))
})

test('per-user concurrency queues excess jobs while another user still runs', async () => {
  const held=deferred(), running=[]
  const jobs=await fixture({ concurrency:1, run:async job=>{running.push(job.owner);if(job.owner==='alice')await held.promise;return {text:'ok',files:[],images:[]}} })
  await start(jobs); await start(jobs); await start(jobs,'bob')
  await until(()=>running.includes('bob'))
  assert.equal(running.filter(owner=>owner==='alice').length,1)
  held.resolve(); await until(()=>running.filter(owner=>owner==='alice').length===2)
})

test('cancelled running and queued jobs do not deliver late results or affect another requester', async () => {
  const held=deferred(), sent=[]
  const jobs=await fixture({concurrency:1,run:async()=>{await held.promise;return{text:'late',files:[],images:[]}},deliver:async job=>sent.push(job.owner)})
  await start(jobs); await start(jobs); await start(jobs,'bob')
  await until(async()=> (await jobs.list('alice','chat'))[0].state==='running')
  assert.equal(await jobs.cancel('alice','chat'),2)
  held.resolve()
  await until(()=>sent.includes('bob'))
  assert.ok(!sent.includes('alice'))
  assert.ok((await jobs.list('alice','chat')).every(job=>job.state==='cancelled'))
})

test('restart marks unfinished work interrupted without replaying external actions', async () => {
  const root=await mkdtemp(join(tmpdir(),'sangi-job-recovery-')), held=deferred()
  const first=createJobManager({root,run:()=>held.promise,deliver:async()=>{}})
  await start(first)
  await until(async()=> (await first.list('alice','chat'))[0].state==='running')
  let replayed=false
  const second=createJobManager({root,run:async()=>{replayed=true},deliver:async()=>{}})
  await second.load()
  const [job]=await second.list('alice','chat')
  assert.equal(job.state,'interrupted')
  assert.match(job.result,/not repeated/)
  assert.equal(replayed,false)
  await first.cancel('alice','chat'); held.resolve({text:'ignored',files:[],images:[]})
})

test('a failed delivery is recorded separately from completed work and is not blindly resent', async () => {
  const jobs=await fixture({run:async()=>({text:'done',files:[],images:[]}),deliver:async()=>{throw new Error('offline')}})
  await start(jobs)
  await until(async()=> (await jobs.list('alice','chat'))[0].delivery==='uncertain')
  assert.equal((await jobs.list('alice','chat'))[0].state,'completed')
})

test('fast completion waits for the dispatch reply and reconnect does not bypass that ordering', async () => {
  const ack=deferred(), sent=[]
  const jobs=await fixture({run:async()=>({text:'ready',files:[],images:[]}),deliver:async()=>sent.push('result')})
  await start(jobs,'alice','chat',{acknowledged:ack.promise})
  await until(async()=> (await jobs.list('alice','chat'))[0].state==='completed')
  const flush=jobs.flushNotices()
  await new Promise(resolve=>setTimeout(resolve,20))
  assert.deepEqual(sent,[])
  sent.push('dispatch reply');ack.resolve()
  await flush
  assert.deepEqual(sent,['dispatch reply','result'])
})

test('resuming work preserves identity and rejects another user or conversation', async () => {
  const jobs=await fixture({run:async()=>({text:'verified',files:[],images:[]})})
  const first=await start(jobs)
  await until(async()=> (await jobs.list('alice','chat'))[0].delivery==='submitted')
  await assert.rejects(jobs.start({owner:'bob',scope:'chat',tenant:'alice',resumeId:first.id,request:{}}),/not available/)
  await assert.rejects(jobs.start({owner:'alice',scope:'elsewhere',tenant:'alice',resumeId:first.id,request:{}}),/not available/)
  // Completion may precede final cleanup of the active execution slot.
  await new Promise(resolve=>setTimeout(resolve,10))
  const resumed=await jobs.start({owner:'alice',scope:'chat',tenant:'alice',resumeId:first.id,request:{prompt:'the missing detail'}})
  assert.equal(resumed.id,first.id)
  await until(async()=> (await jobs.list('alice','chat'))[0].delivery==='submitted')
})

test('concurrent dispatches cannot race past the per-user queue limit',async()=>{
  const held=deferred()
  const jobs=await fixture({perUserLimit:3,concurrency:1,run:async()=>{await held.promise;return{text:'ok',files:[],images:[]}}})
  const attempts=await Promise.allSettled(Array.from({length:10},()=>start(jobs)))
  assert.equal(attempts.filter(result=>result.status==='fulfilled').length,3)
  assert.equal(attempts.filter(result=>result.status==='rejected').length,7)
  await jobs.cancel('alice','chat');held.resolve()
})

test('an uncertain abort still clears every queued task and suppresses late worker output',async()=>{
  const held=deferred(),sent=[]
  const jobs=await fixture({concurrency:1,run:async(_job,_request,control)=>{control.setCancel(async()=>{throw new Error('engine disconnected')});await held.promise;return{text:'late',files:[],images:[]}},deliver:async()=>sent.push('unexpected')})
  await start(jobs);await start(jobs)
  await until(async()=> (await jobs.list('alice','chat'))[0].state==='running')
  await assert.rejects(jobs.cancel('alice','chat'),/could not be confirmed/)
  assert.ok((await jobs.list('alice','chat')).every(job=>job.state==='cancelled'))
  held.resolve();await new Promise(resolve=>setTimeout(resolve,20))
  assert.deepEqual(sent,[])
})
