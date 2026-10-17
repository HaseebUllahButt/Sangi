// Compact private chat and worker histories without exposing an engine port.
import { readFile } from 'node:fs/promises'
import { knownTenants, ensureTenant, stopTenants } from '../src/isolation/tenants.js'
import { requestBackend } from '../src/isolation/transport.js'
import { BRAIN_MODELS, modelPayload } from '../src/model-policy.js'

const { providerID, modelID } = modelPayload(BRAIN_MODELS[0])
let failures = 0
try {
  for (const identity of await knownTenants()) {
    const backend = await ensureTenant(identity.owner, identity.chatId)
    const map = JSON.parse(await readFile(backend.sessionFile, 'utf8').catch(() => '{}'))
    for (const sid of Object.values(map)) {
      try {
        const res = await requestBackend(backend, `http://engine/session/${sid}/summarize`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ providerID, modelID, auto: true }), timeoutMs: 300_000,
        })
        if (!res.ok) throw new Error(`status ${res.status}`)
        console.log(`compacted ${identity.id} ${sid}`)
      } catch (error) { failures++; console.error(`compaction failed: ${error.message}`) }
    }
  }
} finally { await stopTenants() }
process.exitCode = failures ? 1 : 0
