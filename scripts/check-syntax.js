import { readdir, readFile, stat } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let checked = 0
let failed = false
const localImport = /\b(?:from\s*|import\s*\(\s*|import\s*)['"](\.[^'"\n]+)['"]/g
async function check(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) { await check(path); continue }
    if (!/\.(?:js|sh)$/.test(entry.name)) continue
    const result = entry.name.endsWith('.sh')
      ? spawnSync('bash', ['-n', path], { stdio: 'inherit' })
      : spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' })
    checked++
    if (result.error || result.status !== 0) failed = true
    if (entry.name.endsWith('.js')) {
      for (const [, ref] of (await readFile(path, 'utf8')).matchAll(localImport)) {
        if (!await stat(resolve(dirname(path), ref)).catch(() => null)) {
          console.error(`Missing import in ${path.slice(root.length + 1)}: ${ref}`)
          failed = true
        }
      }
    }
  }
}
for (const dir of ['src', 'scripts', 'test', '.opencode/tools', '.opencode/plugins']) await check(join(root, dir))
console.log(`Checked syntax and local imports in ${checked} files.`)
process.exitCode = failed ? 1 : 0
