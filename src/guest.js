import { CHAT_GUESTS } from './config.js'
import { content } from './wa/incoming.js'
import { sendText, markRead, presence } from './wa/send.js'
import { scoped } from './log.js'

const log = scoped('guest')
const chats = new Map()
const SYSTEM = 'You are a friendly WhatsApp assistant. Reply briefly, in the language used by the person. You have no access to devices, files, other people’s chats or private accounts. Never claim to have done an action you cannot perform. If asked to do such an action, explain the limit plainly.'

export function isGuest(msg) {
  return !msg.isGroup && CHAT_GUESTS.includes(String(msg.number || ''))
}

async function answer(history) {
  const key = process.env.GROQ_API_KEY?.trim()
  if (!key) throw new Error('chat service is not configured')
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'openai/gpt-oss-20b', messages: [{ role: 'system', content: SYSTEM }, ...history], max_completion_tokens: 1024, reasoning_effort: 'low' }),
    signal: AbortSignal.timeout(45000),
  })
  if (!res.ok) throw new Error(`chat service returned ${res.status}`)
  const result = await res.json()
  const reply = String(result.choices?.[0]?.message?.content || '').trim()
  if (!reply) throw new Error('chat service returned an empty reply')
  return reply
}

async function run(msg) {
  const chat = chats.get(msg.number)
  const destination = msg.chat
  try {
    await markRead(msg.key)
    await presence(destination, 'composing')
    if (!['text', 'voice'].includes(msg.kind)) {
      await sendText(destination, 'Please send a text or voice note.')
      return
    }
    const { text } = await content(msg, `guest-${msg.number}`)
    if (!text) return
    const request = [...chat.history, { role: 'user', content: text }].slice(-20)
    const reply = await answer(request)
    chat.history = [...request, { role: 'assistant', content: reply }].slice(-20)
    await sendText(destination, reply)
  } catch (err) {
    log('reply failed:', err.message)
    await sendText(destination, 'I could not reply just now. Please try again.').catch(() => {})
  } finally {
    await presence(destination, 'paused')
  }
}

// Keep one conversation in order without sharing the owner's Helm session.
export function receiveGuest(msg) {
  if (!chats.has(msg.number)) chats.set(msg.number, { history: [], tail: Promise.resolve(), queued: 0 })
  const chat = chats.get(msg.number)
  if (chat.queued >= 8) return sendText(msg.chat, 'Please wait for my reply before sending more messages.')
  chat.queued++
  const next = chat.tail.then(() => run(msg)).finally(() => { chat.queued-- })
  chat.tail = next.catch(() => {})
  return next
}
