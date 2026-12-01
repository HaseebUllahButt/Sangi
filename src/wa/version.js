import { DEFAULT_CONNECTION_CONFIG, fetchLatestWaWebVersion } from '@whiskeysockets/baileys'
import { state, save } from '../state.js'

const rejectedVersions = new Set()

function isVersion(version) {
  return Array.isArray(version) && version.length === 3 &&
    version.every((part) => Number.isSafeInteger(part) && part >= 0)
}

export async function resolveVersion() {
  const web = await fetchLatestWaWebVersion({
    cache: 'no-store',
    signal: AbortSignal.timeout(8_000),
  })
  const candidates = [web.isLatest ? web.version : null, state.whatsappVersion, DEFAULT_CONNECTION_CONFIG.version]
    .filter(isVersion)

  const next = candidates.find((version) => !rejectedVersions.has(version.join('.')))
  if (next) return next

  // A 405 can clear on its own. After trying every candidate, start over
  // at the normal reconnect interval so we can recover from a temporary failure.
  rejectedVersions.clear()
  return candidates[0]
}

export function rejectVersion(version) {
  rejectedVersions.add(version.join('.'))
}

export async function rememberVersion(version) {
  rejectedVersions.clear()
  const saved = state.whatsappVersion
  if (isVersion(saved) && version.join('.') === saved.join('.')) return
  state.whatsappVersion = version
  await save()
}
