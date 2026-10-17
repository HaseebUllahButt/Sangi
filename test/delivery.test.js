import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The workspace path is read when brain.js loads, so point it at a scratch dir
// before importing. The live workspace must not be touched by tests.
const dir = await mkdtemp(join(tmpdir(), 'sangi-workspace-'))
process.env.WORKSPACE_DIR = dir
const { collectWorkspaceOutputs, findMentionedFiles } = await import('../src/brain.js')

const fresh = () => Date.now() - 60_000

test('a file nested in a subfolder is collected', async () => {
  const nested = join(dir, 'lms-lecture-slides', 'CS-417 Large Language Models', 'Lab 3 Manual.docx')
  await mkdir(join(dir, 'lms-lecture-slides', 'CS-417 Large Language Models'), { recursive: true })
  await writeFile(nested, 'x')
  const out = await collectWorkspaceOutputs(fresh(), [])
  assert.ok(out.some((f) => f.path === nested), 'nested docx should be delivered')
})

test('a notebook (.ipynb) is deliverable', async () => {
  const nb = join(dir, 'course', 'Lab 3 Notebook.ipynb')
  await mkdir(join(dir, 'course'), { recursive: true })
  await writeFile(nb, '{}')
  const out = await collectWorkspaceOutputs(fresh(), [])
  assert.ok(out.some((f) => f.path === nb), 'ipynb should be deliverable')
})

test('node_modules is never walked', async () => {
  const buried = join(dir, 'node_modules', 'pkg', 'README.pdf')
  await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true })
  await writeFile(buried, 'x')
  const out = await collectWorkspaceOutputs(fresh(), [])
  assert.ok(!out.some((f) => f.path === buried), 'node_modules files must not be attached')
})

test('files older than the turn are not re-sent', async () => {
  const out = await collectWorkspaceOutputs(Date.now() + 60_000, [])
  assert.equal(out.length, 0)
})

test('a backticked filename with spaces resolves recursively', async () => {
  const nested = join(dir, 'lms-lecture-slides', 'CS-417 Large Language Models', 'Lab 3 Manual.docx')
  const found = await findMentionedFiles('here it is: `Lab 3 Manual.docx`')
  assert.deepEqual(found, [nested])
})

test('a bare filename resolves against the recursive index', async () => {
  const nb = join(dir, 'course', 'Lab 3 Notebook.ipynb')
  const found = await findMentionedFiles('I grabbed Lab 3 Notebook.ipynb for you')
  assert.ok(found.includes(nb))
})

test('a reply with no real file reference yields nothing', async () => {
  assert.deepEqual(await findMentionedFiles('all done, nothing attached'), [])
})

test('scoped basename lookup never attaches a file from another conversation', async () => {
  const own = join(dir, 'chat-a')
  const foreign = join(dir, 'chat-b')
  await mkdir(own, { recursive: true })
  await mkdir(foreign, { recursive: true })
  await writeFile(join(foreign, 'private.pdf'), 'private')
  const options = { roots: [own], allowAbsolute: false }
  assert.deepEqual(await findMentionedFiles('`private.pdf`', options), [])
  assert.deepEqual(await findMentionedFiles('`../chat-b/private.pdf`', options), [])
  assert.deepEqual(await findMentionedFiles(`\`${join(foreign, 'private.pdf')}\``, options), [])
})

test('an ambiguous basename does not arbitrarily choose one course file', async () => {
  const own = join(dir, 'ambiguous')
  for (const course of ['math', 'physics']) {
    await mkdir(join(own, course), { recursive: true })
    await writeFile(join(own, course, 'lecture.pdf'), course)
  }
  assert.deepEqual(await findMentionedFiles('`lecture.pdf`', { roots: [own] }), [])
})
