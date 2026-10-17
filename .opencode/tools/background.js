import http from 'node:http'
import { tool } from '@opencode-ai/plugin'

export default tool({
  description: 'Dispatch an authorized task into your private background worker while this conversation stays available. Resolve references and preserve constraints. Do not include credentials in task descriptions; the worker receives the original current message and attachments. A queued task is not completed. Use resume with a job_id to continue its existing worker history after the user supplies missing information. Status/cancel apply only to this requester in this conversation.',
  args: {
    action: tool.schema.enum(['start', 'resume', 'status', 'cancel']),
    task: tool.schema.string().max(12000).optional(),
    kind: tool.schema.enum(['portal', 'web', 'files', 'code', 'other']).optional(),
    job_id: tool.schema.string().max(64).optional(),
  },
  async execute(args, context) {
    const body = JSON.stringify({ ...args, sessionID: context.sessionID })
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: '/run/sangi/jobs.sock', path: '/background', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, res => {
        let text = ''
        res.on('data', chunk => { text += chunk })
        res.on('end', () => res.statusCode === 200 ? resolve(text) : reject(new Error(text)))
      })
      req.setTimeout(15_000, () => req.destroy(new Error('Dispatch did not confirm acceptance')))
      req.on('error', reject); req.end(body)
    })
  },
})
