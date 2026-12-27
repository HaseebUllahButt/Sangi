// The dispatcher chooses message numbers only. It cannot rewrite an order,
// invent a recipient, or move an attachment away from its caption.
// Keep routing rules in assistant/AGENTS.md. Only message and task data
// belong in the visible chat. Indent multiline text to preserve boundaries.
const inline = text => String(text ?? '').replace(/\s+/g, ' ').trim()

export function prompt(messages, tasks, chat = [], pendingCheck = null) {
  // A result that shows under its task is not repeated here.
  chat = chat.filter(line => !tasks.some(t => t.lastReply && line.endsWith(inline(t.lastReply))))
  const lines = ['[Sangi dispatcher]']
  for (const m of messages) {
    const tags = [
      m.held && 'held', m.forwarded && 'forwarded', m.kind !== 'text' && m.kind,
      inline(m.filename), m.preview,
    ].filter(Boolean)
    const label = tags.length ? `[${tags.join(', ')}] ` : ''
    const body = String(m.text || '').replace(/\r\n?|\n/g, '\n   ')
    lines.push(`${m.id}. ${label}${body}`.trimEnd())
    if (m.quote) {
      const task = m.quote.task ? ` #${m.quote.task}` : ''
      lines.push(`   Quoted${task}: ${inline(m.quote.text) || m.quote.kind}`)
    }
  }
  if (pendingCheck) {
    const label = pendingCheck.taskId ? `#${pendingCheck.taskId} ${inline(pendingCheck.title)}` : 'new job'
    lines.push('', `Pending picture check (route a short answer/code to this task)`, `- ${label}`)
    if (pendingCheck.after) lines.push(`   Continue: ${inline(pendingCheck.after)}`)
  }
  if (chat.length) lines.push('', 'Chat since your last decision', ...chat.map(line => `   ${line}`))
  if (tasks.length) lines.push('', 'Recent tasks')
  for (const t of tasks) {
    lines.push(`#${t.id} ${inline(t.title)}${t.active ? ' (running)' : ''}`)
    if (t.lastReply) lines.push(`   Last reply: ${inline(t.lastReply)}`)
  }
  return lines.join('\n')
}

export function plan(text, count, tasks) {
  const { jobs = [], hold = [], say = [], reply = '', reaction } = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))
  if (![jobs, hold, say].every(Array.isArray) || typeof reply !== 'string') throw Error('invalid route')
  const used = new Set()
  for (const job of jobs) {
    if (!Array.isArray(job.ids) || !job.ids.length) throw Error('empty job')
    if (job.song != null) {
      if (typeof job.song !== 'string' || !job.song.trim()) throw Error('invalid song')
      job.song = job.song.trim()
      if (typeof job.title !== 'string' || !job.title.trim()) job.title = `Send ${job.song.slice(0, 40)}`
    } else if (job.task != null) {
      const id = String(job.task)
      if (!tasks.some(t => t.id === id) || used.has(id)) throw Error('invalid task')
      used.add(id)
    } else if (typeof job.title !== 'string' || !job.title.trim()) throw Error('missing title')
  }
  const ids = [...jobs.flatMap(j => j.ids), ...hold, ...say].sort((a, b) => a - b)
  if (ids.length !== count || ids.some((id, i) => id !== i + 1)) throw Error('missing or repeated message')
  if ((say.length || !jobs.length) && !reply.trim()) throw Error('missing reply')
  return { jobs, hold, say, reply: reply.trim(), reaction }
}

// A reaction is optional. A bad choice must never invalidate a reply.
// Keep simple acknowledgments working in chats started before this feature.
const casual = new Set(['👍', '❤️', '😂', '🔥', '👏', '🤝', '🫡', '😅'])
export function casualReaction(text, choice) {
  if (casual.has(choice)) return choice
  const message = text.trim().toLowerCase().replace(/[.!]+$/, '')
  if (/^(thanks|thank you|ty|shukriya)( (bro|man|yaar|sangi))?$/.test(message)) return '❤️'
  if (/^(lol+|lmao+|(?:ha){2,}|😂+)$/.test(message)) return '😂'
  if (/^(nice|great|perfect|sounds good|got it|👍)$/.test(message)) return '👍'
  return null
}
