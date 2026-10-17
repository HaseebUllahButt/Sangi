// Keep operational failures factual. Never imply an uncertain action is safe
// to repeat, or that compaction succeeded without a confirmed result.
export function failureLine(err) {
  switch (err?.kind) {
    case 'isolation': return 'Your private workspace could not start. This machine needs working Linux user namespaces, bubblewrap, and a native OpenCode installation.'
    case 'partial': return "The connection failed before I could confirm the result. I haven't repeated the action."
    case 'ratelimit': return 'The service is rate-limited. Try again in a minute.'
    case 'provider': return 'The configured services are unavailable or need their login or credits fixed.'
    case 'context': return "This conversation is too long to process right now. I couldn't finish that request."
    case 'transient': return "The service didn't respond. Try again shortly."
    case 'empty': return "I didn't get a final answer back, so I can't confirm the result."
    default: return "That request failed. I couldn't finish it."
  }
}
