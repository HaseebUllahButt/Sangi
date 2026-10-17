import { isAbsolute } from 'node:path'

// Attachment paths are delivery metadata, not prose for the user's phone.
export function attachmentManifest(value) {
  const text = String(value || '')
  const marker = /<attachments>\s*([\s\S]*?)\s*<\/attachments>\s*$/i.exec(text)
  if (!marker) {
    if (/<\/?attachments\b/i.test(text)) throw new Error('Invalid attachment metadata')
    return { text, paths: [] }
  }
  let paths
  try { paths = JSON.parse(marker[1]) } catch { throw new Error('Invalid attachment metadata') }
  if (!Array.isArray(paths) || paths.length > 8 ||
      paths.some(path => typeof path !== 'string' || !isAbsolute(path) || path.includes('\0'))) {
    throw new Error('Invalid attachment metadata')
  }
  const visible = text.slice(0, marker.index).trim()
  if (/<\/?attachments\b/i.test(visible)) throw new Error('Invalid attachment metadata')
  return { text: visible, paths: [...new Set(paths)] }
}
