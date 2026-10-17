import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { ROOT } from './config.js'
import { createJobManager } from './jobs.js'
import { ask, abortTurn, textPart } from './brain.js'
import { deliver } from './deliver.js'
import * as access from './access.js'
import * as groups from './groups.js'
import { isGroup } from './jid.js'
import { bindBackground } from './isolation/broker.js'
import { privateDirectory } from './isolation/tenants.js'

export function createWorkManager({ root = join(ROOT, 'runtime', 'jobs'), execute = ask, send = deliver,
  authorize = async job => !access.isForceUnverified(job.owner) && access.isVerified(job.owner) && (!isGroup(job.scope) || groups.isActive(job.scope)),
} = {}) {
  const manager = createJobManager({ root, authorize,
    async run(job, request, control) {
      const backend = request.backend
      const sessionId = `${job.scope}::job-${job.id}`
      const outputDir = join(backend.workspace, 'jobs', job.id)
      if (backend.isolated) await privateDirectory(backend, outputDir)
      else await mkdir(outputDir, { recursive: true })
      control.setCancel(() => abortTurn(sessionId, job.owner))
      let workerSid
      try { return await execute(sessionId, [
        textPart('[Background task: Execute this work now in your private user sandbox. Do not delegate or call the background tool. Preserve the original requester scope and authority. Report a verified outcome or the exact blocker. If the user supplies missing information later, this worker conversation can resume.]'),
        textPart(`[Resolved task: ${request.prompt}]`),
        ...request.parts,
      ], false, null, job.owner, {
        backend, signal: control.signal, agent: 'worker', outputDir,
        onSession: backend.isolated || backend.dispatch ? async sid => {
          workerSid = sid
          await bindBackground(backend, null, null, manager)
          backend.workers.add(sid)
        } : undefined,
        system: `Complete the authorized background task. Follow AGENTS.md, the supplied role and scope, and the user's constraints. Use tools inside this private sandbox. Do not claim a scheduled action was delivered. Do not repeat uncertain external actions. Save deliverables in /app/workspace/jobs/${job.id}. Attach existing files with a trailing <attachments>["/app/workspace/path"]</attachments> manifest, removed before delivery.`,
      }) } finally { if (workerSid) backend.workers.delete(workerSid) }
    },
    async deliver(job, out, request) {
      await send(request?.jid || job.replyJid || job.scope, out, request?.quoted)
    },
    report: error => console.error('[background]', error?.message),
  })
  return manager
}

export const work = createWorkManager()
