import http from 'node:http'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'

// Only a live foreground session binding may dispatch. The socket is mounted
// into exactly one tenant. Owner, chat, role and attachments come from the
// controller's binding, never from tool arguments supplied by a model.
export async function bindBackground(tenant, sid, binding, jobs) {
  tenant.bindings ||= new Map()
  if (sid) tenant.bindings.set(sid, binding)
  tenant.workers ||= new Set()
  if (tenant.broker) return
  const server = http.createServer(async (req, res) => {
    const reply = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    try {
      if (req.method !== 'POST' || !['/background', '/tool-check'].includes(req.url)) return reply(404, { error: 'Not found' })
      let body = ''
      for await (const chunk of req) { body += chunk; if (body.length > 24_000) throw new Error('Request is too large') }
      const input = JSON.parse(body)
      if (req.url === '/tool-check') {
        const chat = tenant.bindings.get(input.sessionID)
        const worker = tenant.workers.has(input.sessionID)
        const allowed = (chat && !chat.signal?.aborted && input.tool === 'background') || (worker && !['background', 'task'].includes(input.tool))
        return reply(200, { allowed: Boolean(allowed) })
      }
      if (!['start', 'resume', 'status', 'cancel'].includes(input.action)) throw new Error('Invalid background action')
      if (input.action === 'resume' && !/^[a-f0-9-]{36}$/.test(input.job_id || '')) throw new Error('A job ID is required to resume work')
      const current = tenant.bindings.get(input.sessionID)
      if (!current || current.signal?.aborted) return reply(403, { error: 'A live foreground conversation is required' })
      if (input.action === 'status') return reply(200, { jobs: await jobs.list(tenant.owner, current.scope) })
      if (input.action === 'cancel') return reply(200, { cancelled: await jobs.cancel(tenant.owner, current.scope, input.job_id || '') })
      if (typeof input.task !== 'string' || !input.task.trim() || input.task.length > 12_000) throw new Error('A bounded task description is required')
      const result = await jobs.start({ owner: tenant.owner, scope: current.scope, tenant: tenant.id,
        kind: input.kind || 'other', resumeId: input.action === 'resume' ? input.job_id : '',
        request: { ...current, backend: tenant, prompt: input.task.trim() },
      })
      reply(200, result)
    } catch (error) { reply(400, { error: error.message }) }
  })
  tenant.broker = server
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(join(tenant.root, 'ipc', 'jobs.sock'), resolve) })
  await chmod(join(tenant.root, 'ipc', 'jobs.sock'), 0o600)
}
