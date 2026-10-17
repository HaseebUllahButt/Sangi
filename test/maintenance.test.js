import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ROOT } from '../src/config.js'

test('backup previews without changing files, then copies nested outputs without moving originals', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sangi-backup-'))
  const source = join(root, 'outputs')
  const drive = join(root, 'drive')
  await mkdir(join(source, 'chat-output'), { recursive: true })
  await mkdir(drive)
  const file = join(source, 'chat-output', 'report.pdf')
  await writeFile(file, 'report contents')
  const env = { ...process.env, WORKSPACE_DIR: source, BACKUP_DRIVE: drive }
  const run = (...args) => spawnSync('bash', [join(ROOT, 'scripts/backup-docs.sh'), ...args], { env, encoding: 'utf8' })
  const preview = run('--dry-run')
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /would copy/)
  assert.deepEqual(await readdir(drive), [])
  const backup = run()
  assert.equal(backup.status, 0, backup.stderr)
  const [date] = await readdir(join(drive, 'whatsapp-docs'))
  const copy = join(drive, 'whatsapp-docs', date, 'chat-output', 'report.pdf')
  assert.equal(await readFile(copy, 'utf8'), 'report contents')
  assert.equal(await readFile(file, 'utf8'), 'report contents')
  await writeFile(file, 'new contents')
  assert.equal(run().status, 0)
  assert.equal(await readFile(copy, 'utf8'), 'report contents', 'existing snapshots must not be overwritten')
})
