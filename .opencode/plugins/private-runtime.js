import http from 'node:http'
const isolated = process.env.SANGI_ISOLATED === '1'

// Keep the provider's normal declared tool harness. Enforce foreground/worker
// capabilities immediately before execution, outside the model's instructions.
export const PrivateRuntime = async () => ({
  'tool.execute.before': async input => {
    if (!isolated) return
    const body = JSON.stringify({ sessionID: input.sessionID, tool: input.tool })
    const allowed = await new Promise((resolve, reject) => {
      const req = http.request({ socketPath: '/run/sangi/jobs.sock', path: '/tool-check', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      }, res => {
        let text = ''
        res.on('data', chunk => { text += chunk })
        res.on('end', () => { try { resolve(res.statusCode === 200 && JSON.parse(text).allowed === true) } catch { resolve(false) } })
      })
      req.setTimeout(5000, () => req.destroy(new Error('Execution scope could not be verified')))
      req.on('error', reject); req.end(body)
    })
    if (!allowed) throw new Error('This conversation can dispatch work with the background tool. Execute tool work only in its authorized background worker; do not run it in the chat turn.')
  },
})
