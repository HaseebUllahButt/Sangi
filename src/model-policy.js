const list = value => String(value).split(',').map(s => s.trim()).filter(Boolean)

// These routes run through the OpenCode server. Do not silently switch to
// paid providers: the configured ladder uses OpenCode free models only.
export const BRAIN_MODELS = [
  process.env.BRAIN_MODEL || 'opencode/mimo-v2.6-flash-free',
  ...list(process.env.BRAIN_FALLBACK_MODELS ?? 'opencode/fledge-alpha-free'),
]
export const VISION_MODELS = list(process.env.BRAIN_VISION_MODELS ?? 'opencode/fledge-alpha-free,opencode/mimo-v2.6-flash-free')

export function legacyRouterPermissions(session, messages) {
  const rules = session.permission
  if (!Array.isArray(rules) || rules.length !== 1 || rules[0].permission !== '*' ||
      rules[0].pattern !== '*' || rules[0].action !== 'deny') return null
  // Remove only the blanket denial installed by our previous router. An
  // explicitly configured read-only session without that marker stays intact.
  const ours = messages.some(m => m.info?.role === 'user' && m.info.tools?.['*'] === false &&
    m.info.system?.startsWith('You are the conversational front desk for this WhatsApp chat.'))
  return ours ? [] : null
}

export function modelsForParts(parts, requested = BRAIN_MODELS) {
  const hasImage = parts.some(p => p.type === 'image' ||
    (p.type === 'file' && (p.mime?.startsWith('image/') || p.url?.startsWith('data:image/'))))
  return [...new Set(hasImage ? VISION_MODELS : requested)]
}

export function modelPayload(value, { chatOnly = false } = {}) {
  const slash = value.indexOf('/')
  const providerID = slash < 0 ? 'opencode' : value.slice(0, slash)
  // Model IDs can contain their own slash, e.g. groq/openai/gpt-oss-120b.
  const modelID = slash < 0 ? value : value.slice(slash + 1)
  return {
    providerID,
    modelID,
    // Do not send OpenAI-specific effort levels to unrelated providers.
    ...(providerID === 'openai' ? { options: { reasoningEffort: chatOnly ? 'low' : 'xhigh' } } : {}),
  }
}

const CONTEXT_RE = /context.*(too|long|large|limit)|token.*limit|max.*tokens|input.*too/i
const PROVIDER_RE = /payment required|insufficient (?:credits|balance)|billing|credit balance|subscription|token refresh failed|invalid.?api.?key|unauthorized|authentication|only be used from within|model.*(?:not found|does not exist|no access)/i
const RATE_LIMIT_RE = /rate.?limit|too many|quota|throttl|429/i
const TRANSIENT_RE = /timeout|timed out|econnreset|socket hang|overloaded|unavailable|internal|bad gateway|502|503|504|connection/i

export function classifyFailure(status, body, err) {
  const text = `${body || ''} ${err?.message || ''}`
  if ([401, 402, 403].includes(Number(status)) || PROVIDER_RE.test(text)) return 'provider'
  if (Number(status) === 429 || RATE_LIMIT_RE.test(text)) return 'ratelimit'
  if (CONTEXT_RE.test(text)) return 'context'
  if (Number(status) === 408 || Number(status) >= 500 || TRANSIENT_RE.test(text)) return 'transient'
  return 'fatal'
}
