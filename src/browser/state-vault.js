import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const PROFILE_ID_INFO = 'sangi-browser-profile-id-v1'
const STATE_INFO = 'sangi-browser-state-v1'

function field(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`browser auth identity field "${name}" must be a nonempty string`)
  }
  return value.trim()
}

export class BrowserStateVault {
  constructor({ rootDir, key }) {
    if (typeof rootDir !== 'string' || !rootDir.trim()) throw new Error('browser state rootDir is required')
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('browser state key must be exactly 32 bytes')
    this.rootDir = rootDir
    this.profileKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), PROFILE_ID_INFO, 32))
    this.stateKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), STATE_INFO, 32))
  }

  profileId({ userId, service, account = 'default' }) {
    const canonical = [field(userId, 'userId'), field(service, 'service'), field(account, 'account')]
    return createHmac('sha256', this.profileKey).update(JSON.stringify(canonical)).digest('hex')
  }

  async load(identity) {
    const id = this.profileId(identity)
    let raw
    try {
      raw = await readFile(this.pathFor(id))
    } catch (err) {
      if (err.code === 'ENOENT') return undefined
      throw err
    }
    const payload = JSON.parse(raw.toString('utf8'))
    if (payload?.version !== 1) throw new Error('unsupported browser state version')
    const decipher = createDecipheriv('aes-256-gcm', this.stateKey, Buffer.from(payload.iv, 'base64'))
    decipher.setAAD(Buffer.from(id, 'utf8'))
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'))
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, 'base64')),
      decipher.final(),
    ])
    return JSON.parse(plain.toString('utf8'))
  }

  async save(identity, storageState) {
    const id = this.profileId(identity)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.stateKey, iv)
    cipher.setAAD(Buffer.from(id, 'utf8'))
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(storageState), 'utf8'),
      cipher.final(),
    ])
    const payload = {
      version: 1,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 })
    const path = this.pathFor(id)
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
    await writeFile(tmp, JSON.stringify(payload), { mode: 0o600 })
    await rename(tmp, path)
    await chmod(path, 0o600)
    return id
  }

  pathFor(id) {
    return join(this.rootDir, `${id}.json`)
  }
}
