import { stat } from 'node:fs/promises'

const guestUrl = new URL('./guest.js', import.meta.url)
let version
let active

// Reload guest behavior on the next message after an edit. Core changes still
// require a restart; messages already being handled finish on their old code.
export async function receiveGuest(msg) {
  const nextVersion = (await stat(guestUrl)).mtimeMs
  if (nextVersion !== version || !active) {
    active = import(`${guestUrl.href}?v=${nextVersion}`)
    version = nextVersion
  }
  return (await active).receiveGuest(msg)
}
