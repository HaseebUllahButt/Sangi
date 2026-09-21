import { digitsOf, isGroup } from './jid.js'

export function sessionKey(jid, number = '') {
  if (isGroup(jid)) return jid
  const digits = digitsOf(number)
  return digits ? `${digits}@s.whatsapp.net` : jid
}
