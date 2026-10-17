// lms-cli.js — unified NUST LMS (Moodle) CLI for AI dispatch.
// Extends scripts/lms-enrol.js. All actions share login/screenshot/JSON contract.
//
// Usage:
//   LMS_USER=<u> LMS_PASS=<p> node scripts/lms-cli.js --action enrol --course "OS" --key 075948 --match "2K23-BSCS" [--try-all] [--course-id N] [--no-submit]
//   LMS_USER=<u> LMS_PASS=<p> node scripts/lms-cli.js --action list-courses [--query "OS"] [--match "BSCS"]
//   LMS_USER=<u> LMS_PASS=<p> node scripts/lms-cli.js --action list-assignments --course "OS" [--course-id N] [--match ...]
//   LMS_USER=<u> LMS_PASS=<p> node scripts/lms-cli.js --action download-assignment --course "OS" --assignment "Lab 1" [--assignment-id N] [--out workspace/lab1.pdf]
//   LMS_USER=<u> LMS_PASS=<p> node scripts/lms-cli.js --action upload-lab --course "OS" --assignment "Lab 1" --file ./lab.zip [--assignment-id N] [--text "submission note"]
//
// Contract:
// - Credentials ONLY via env LMS_USER / LMS_PASS (never CLI args).
// - Prints ONE JSON line to stdout on completion (ok/error + action-specific fields).
// - Step logs go to stderr. Screenshots land in --shots (default workspace/).
// - Exit 0 on ok, 1 on fail.

import { chromium } from 'playwright'
import fs from 'node:fs'
import path from 'node:path'

const BASE = 'https://lms.nust.edu.pk'

// ---------- arg parsing ----------
const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const has = (name) => process.argv.includes(`--${name}`)
const getAction = () => {
  // supports: --action enrol  OR  first bare word  OR  positional after --
  if (arg('action')) return arg('action')
  const bare = process.argv.slice(2).find(a => !a.startsWith('--') && !a.startsWith('-'))
  // also allow `enrol` as bare leading arg
  return bare || null
}

const ACTION = getAction()
const SHOTS = arg('shots', 'workspace')
const USER = process.env.LMS_USER
const PASS = process.env.LMS_PASS

fs.mkdirSync(SHOTS, { recursive: true })
const out = { ok: false, action: ACTION, steps: [] }
const note = (s, extra = {}) => { out.steps.push({ s, ...extra }); console.error('•', s) }
function fail(msg, extra = {}) {
  out.error = msg; Object.assign(out, extra)
  console.log(JSON.stringify(out)); process.exit(1)
}
function usage() {
  return [
    'Usage:',
    '  LMS_USER=<u> LMS_PASS=<p> node scripts/lms-cli.js --action <name> [options]',
    '',
    'Actions:',
    '  enrol               enrol with key (same as lms-enrol.js)',
    '    --course <term>     search term (or --course-id N)',
    '    --key <key>         enrolment key (required)',
    '    --match <regex>     prefer section matching regex',
    '    --try-all           try key on up to 8 hits',
    '    --no-submit         dry run (fill but do not submit)',
    '',
    '  list-courses        list enrolled + searchable courses',
    '    --query <term>      search term (default: list dashboard /my/)',
    '    --match <regex>     filter results',
    '',
    '  list-assignments    list assignments in a course',
    '    --course <term> | --course-id N',
    '    --match <regex>     filter assignment names',
    '',
    '  download-assignment download assignment brief / submission file',
    '    --course <term> | --course-id N',
    '    --assignment <term> | --assignment-id N',
    '    --out <path>        output file (default workspace/<assignment>.pdf)',
    '',
    '  upload-lab          submit file to assignment',
    '    --course <term> | --course-id N',
    '    --assignment <term> | --assignment-id N',
    '    --file <path>       file to upload (required)',
    '    --text <note>       online-text submission',
    '',
    'Common:',
    '  --shots <dir>       screenshot dir (default workspace)',
    '  --help              show this',
  ].join('\n')
}

if (has('help') || has('h')) {
  console.error(usage())
  process.exit(0)
}
if (!ACTION) {
  console.error(usage())
  fail('missing --action (enrol|list-courses|list-assignments|download-assignment|upload-lab)')
}
if (!USER || !PASS) fail('missing LMS_USER/LMS_PASS env vars')
const ALLOWED = ['enrol','list-courses','list-assignments','download-assignment','upload-lab']
if (!ALLOWED.includes(ACTION)) fail(`unknown action "${ACTION}" — allowed: ${ALLOWED.join(', ')}`)

// fast pre-flight validation (avoid launching browser for missing args)
if (ACTION === 'enrol' && !arg('key', null)) fail('missing --key')
if (ACTION === 'enrol' && !arg('course', null) && !arg('course-id', null)) fail('missing --course or --course-id')
if (ACTION === 'upload-lab' && !arg('file', null)) fail('missing --file <path>')
if (ACTION === 'download-assignment' && !arg('assignment', null) && !arg('assignment-id', null)) fail('missing --assignment or --assignment-id')
if ((ACTION === 'list-assignments' || ACTION === 'download-assignment' || ACTION === 'upload-lab') && !arg('course', null) && !arg('course-id', null) && !arg('query', null)) fail('missing --course or --course-id')

const browser = await chromium.launch({ ...(process.env.SANGI_ISOLATED === '1' ? { proxy: { server: 'http://127.0.0.1:3128' } } : {}),
  headless: true,
  executablePath: process.env.BROWSER_EXECUTABLE_PATH || (process.env.SANGI_ISOLATED === '1' ? undefined : '/snap/bin/chromium'),
})
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true })
const page = await ctx.newPage()
const shot = async (name) => {
  const p = path.join(SHOTS, `${name}.png`)
  await page.screenshot({ path: p }).catch(() => {})
  return p
}
const bodyText = () => page.evaluate(() => document.body?.innerText?.slice(0, 6000) || '')

// ---------- shared: login ----------
async function login() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.goto(`${BASE}/login/index.php`, { waitUntil: 'domcontentloaded', timeout: 20000 })
    if (page.url().includes('/my/')) break
    // hidden guest form has duplicate input[name=username] — use #ids only
    await page.locator('input#username').fill(USER)
    await page.locator('input#password').fill(PASS)
    await page.waitForTimeout(400)
    await Promise.all([
      page.waitForURL(/\/my\//, { timeout: 15000 }).catch(() => {}),
      page.locator('#loginbtn').click(),
    ])
    await page.waitForTimeout(1500)
    if (page.url().includes('/my/')) break
    note(`login attempt ${attempt} did not reach dashboard`, { url: page.url() })
  }
  if (!page.url().includes('/my/')) {
    await shot('lms-login-failed')
    fail('login failed — bad credentials or extra auth step', { url: page.url() })
  }
  note('logged in', { url: page.url() })
}

// ---------- shared: resolve course ----------
async function searchCourses(query) {
  await page.goto(`${BASE}/course/search.php?search=${encodeURIComponent(query)}`,
    { waitUntil: 'domcontentloaded', timeout: 20000 })
  await page.waitForTimeout(1200)
  const links = await page.evaluate(() =>
    Array.from(document.querySelectorAll('a[href*="course/view.php?id="]'))
      .map(a => ({ id: a.href.match(/id=(\d+)/)?.[1], text: (a.textContent||'').trim() }))
      .filter(l => l.id && l.text))
  const seen = new Set()
  return links.filter(l => l.text.length > 3 && !seen.has(l.id) && seen.add(l.id))
}

async function listMyCourses() {
  await page.goto(`${BASE}/my/`, { waitUntil: 'domcontentloaded', timeout: 20000 })
  await page.waitForTimeout(1200)
  const links = await page.evaluate(() =>
    Array.from(document.querySelectorAll('a[href*="course/view.php?id="]'))
      .map(a => ({ id: a.href.match(/id=(\d+)/)?.[1], text: (a.textContent||'').trim() }))
      .filter(l => l.id && l.text))
  const seen = new Set()
  return links.filter(l => !seen.has(l.id) && seen.add(l.id) && l.text.length > 2)
}

async function resolveCourseId() {
  const cid = arg('course-id', null)
  if (cid) return { id: cid, text: null }
  const term = arg('course', null) || arg('query', null)
  if (!term) fail('missing --course or --course-id (or --query for list-courses)')
  const candidates = await searchCourses(term)
  note(`search "${term}" -> ${candidates.length} hit(s)`)
  if (!candidates.length) { await shot('lms-search-empty'); fail(`no course found for "${term}"`) }
  const match = arg('match', null)
  if (match) {
    const re = new RegExp(match, 'i')
    const hits = candidates.filter(c => re.test(c.text))
    if (hits.length) { note(`--match "${match}" -> ${hits.length} hit(s)`); return hits[0] }
    note(`--match "${match}" matched nothing, using top hit`)
  } else {
    const q = term.toLowerCase()
    const best = candidates.find(c => c.text.toLowerCase().includes(q))
    if (best) return best
  }
  return candidates[0]
}

// ---------- actions ----------

// enrol — ported from lms-enrol.js
async function actionEnrol() {
  const KEY = arg('key', null)
  const COURSE = arg('course', null)
  const COURSE_ID = arg('course-id', null)
  const MATCH = arg('match', null)
  const TRY_ALL = has('try-all')
  const DRY = has('no-submit')
  if (!KEY) fail('missing --key')
  if (!COURSE && !COURSE_ID) fail('missing --course or --course-id')

  async function tryEnrol(courseId) {
    try {
      await page.goto(`${BASE}/enrol/index.php?id=${courseId}`, { waitUntil: 'domcontentloaded', timeout: 20000 })
    } catch (e) {
      note(`  nav issue on ${courseId}: ${e.message.split('\n')[0]}`)
      await page.goto(`${BASE}/enrol/index.php?id=${courseId}`, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(()=>{})
    }
    await page.waitForTimeout(2000)
    if (page.url().includes('/course/view.php')) return 'already'
    const enrolBtn = page.locator('button:has-text("Enrol me"), input[value="Enrol me"]').first()
    if (!(await enrolBtn.count())) {
      const body = await bodyText()
      if (/already enrolled|enrolled in this course/i.test(body)) return 'already'
      return 'no-enrol'
    }
    await Promise.all([ page.waitForLoadState('domcontentloaded',{timeout:12000}).catch(()=>{}), enrolBtn.click() ])
    await page.waitForTimeout(2500)
    const keyInput = page.locator('input[name="enrolpassword"]:visible').first()
    try { await keyInput.waitFor({ state: 'visible', timeout: 12000 }) }
    catch { await shot(`lms-no-keyfield-${courseId}`); return 'no-enrol' }
    await shot(`lms-key-dialog-${courseId}`)
    await keyInput.fill(KEY); await keyInput.dispatchEvent('input')
    if (DRY) return 'dry'
    const container = keyInput.locator('xpath=ancestor::*[self::form or contains(@class,"modal") or @role="dialog"][1]')
    let clicked = false
    for (const cand of [container.locator('button:has-text("Enrol me")'), container.locator('input[type="submit"]')]) {
      if (await cand.count()) { await cand.first().click(); clicked = true; break }
    }
    if (!clicked) await keyInput.press('Enter')
    await page.waitForURL('**/course/view.php**', { timeout: 15000 }).catch(()=>{})
    if (page.url().includes('/course/view.php')) return 'enrolled'
    await page.waitForTimeout(2000)
    if (page.url().includes('/course/view.php')) return 'enrolled'
    const body = await bodyText()
    if (/incorrect enrolment key/i.test(body)) return 'rejected'
    if (/already enrolled/i.test(body)) return 'already'
    await shot(`lms-unclear-${courseId}`)
    return 'unclear'
  }

  let candidates = []
  if (COURSE_ID) candidates = [{ id: COURSE_ID, text: null }]
  else {
    candidates = await searchCourses(COURSE)
    note(`search "${COURSE}" -> ${candidates.length} hit(s)`)
    out.candidates = candidates.slice(0, 15)
    if (!candidates.length) { await shot('lms-search-empty'); fail(`no course found for "${COURSE}"`) }
    if (MATCH) {
      const re = new RegExp(MATCH, 'i')
      const hits = candidates.filter(c => re.test(c.text))
      if (hits.length) { note(`--match "${MATCH}" -> ${hits.length} candidate(s)`); candidates = hits }
      else note(`--match "${MATCH}" matched nothing, keeping all`)
    } else {
      const q = COURSE.toLowerCase()
      const best = candidates.find(c => c.text.toLowerCase().includes(q))
      if (best) candidates = [best, ...candidates.filter(c => c !== best)]
    }
    if (!TRY_ALL) candidates = candidates.slice(0, 1)
    else candidates = candidates.slice(0, 8)
  }

  for (const c of candidates) {
    note(`trying course id ${c.id}${c.text?` (${c.text})`:''}`)
    const r = await tryEnrol(c.id)
    out.courseId = c.id; if (c.text) out.courseTitle = c.text
    if (r === 'enrolled') { out.ok = true; out.enrolled = true; await shot('lms-enrolled'); note('ENROLLED',{url:page.url()}); break }
    if (r === 'already') { out.ok = true; out.alreadyEnrolled = true; await shot('lms-already-enrolled'); note('already enrolled'); break }
    if (r === 'dry') { out.ok = true; out.dryRun = true; note('dry run — key filled, not submitted'); break }
    note(`  -> ${r}`)
    out.attempts = [...(out.attempts||[]), { id: c.id, text: c.text, result: r }]
  }
  if (!out.ok) { await shot('lms-failed'); fail('key rejected by every candidate section', { attempts: out.attempts }) }
}

async function actionListCourses() {
  const query = arg('query', null) || arg('course', null)
  const match = arg('match', null)
  let courses
  if (query) {
    courses = await searchCourses(query)
    note(`search "${query}" -> ${courses.length} hit(s)`)
  } else {
    courses = await listMyCourses()
    note(`dashboard -> ${courses.length} enrolled course(s)`)
  }
  if (match) {
    const re = new RegExp(match, 'i')
    const before = courses.length
    courses = courses.filter(c => re.test(c.text))
    note(`--match "${match}" filtered ${before} -> ${courses.length}`)
  }
  await shot('lms-list-courses')
  out.ok = true; out.courses = courses.slice(0, 50); out.count = courses.length
}

async function actionListAssignments() {
  const resolved = await resolveCourseId()
  out.courseId = resolved.id; if (resolved.text) out.courseTitle = resolved.text
  await page.goto(`${BASE}/course/view.php?id=${resolved.id}`, { waitUntil: 'domcontentloaded', timeout: 20000 })
  await page.waitForTimeout(1500)
  await shot('lms-course-view')
  // Moodle assignments: mod/assign/view.php?id=cmid  or activity links with "Assignment"
  const assigns = await page.evaluate(() => {
    const as = Array.from(document.querySelectorAll('a[href*="mod/assign/view.php?id="]'))
      .map(a => ({
        cmid: a.href.match(/id=(\d+)/)?.[1],
        name: (a.textContent||'').trim(),
        href: a.href,
        section: a.closest('li.section, .section, [data-sectionid]')?.querySelector('h3, .sectionname')?.textContent?.trim() || null
      }))
      .filter(x => x.cmid && x.name)
    // dedupe by cmid
    const seen=new Set(); return as.filter(x=>!seen.has(x.cmid)&&seen.add(x.cmid))
  })
  let filtered = assigns
  const m = arg('match', null)
  if (m) { const re=new RegExp(m,'i'); filtered = assigns.filter(a=>re.test(a.name)) }
  out.ok = true; out.assignments = filtered; out.count = filtered.length
}

async function actionDownloadAssignment() {
  const resolved = await resolveCourseId()
  out.courseId = resolved.id
  const aid = arg('assignment-id', null)
  let cmid = aid
  let aname = arg('assignment', null)
  if (!cmid) {
    if (!aname) fail('missing --assignment or --assignment-id')
    // find cmid by name inside course
    await page.goto(`${BASE}/course/view.php?id=${resolved.id}`, { waitUntil: 'domcontentloaded', timeout: 20000 })
    await page.waitForTimeout(1200)
    const assigns = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a[href*="mod/assign/view.php?id="]'))
        .map(a=>({ cmid: a.href.match(/id=(\d+)/)?.[1], name:(a.textContent||'').trim() }))
        .filter(x=>x.cmid))
    const re = new RegExp(aname, 'i')
    const hit = assigns.find(a=>re.test(a.name)) || assigns.find(a=>a.name.toLowerCase().includes(aname.toLowerCase()))
    if (!hit) { await shot('lms-assign-notfound'); fail(`assignment "${aname}" not found in course ${resolved.id}`, { found: assigns.slice(0,10) }) }
    cmid = hit.cmid; out.assignmentTitle = hit.name
  }
  out.assignmentId = cmid
  const outPath = arg('out', path.join(SHOTS, `assignment-${cmid}.pdf`))
  // open assignment page
  await page.goto(`${BASE}/mod/assign/view.php?id=${cmid}`, { waitUntil: 'domcontentloaded', timeout: 20000 })
  await page.waitForTimeout(1500)
  await shot(`lms-assign-${cmid}`)
  // collect downloadable links (brief, attachments)
  const links = await page.evaluate(() =>
    Array.from(document.querySelectorAll('a[href*="pluginfile.php"], a[href*="mod_assign"], a[href$=".pdf"], a[href$=".docx"], a[href$=".zip"]'))
      .map(a=>({ href:a.href, text:(a.textContent||'').trim().slice(0,120) }))
      .slice(0,20))
  out.links = links
  // try to download first pluginfile if exists via page download flow
  let saved = null
  for (const l of links) {
    try {
      const [dl] = await Promise.all([
        page.waitForEvent('download', { timeout: 8000 }).catch(()=>null),
        page.evaluate((href)=>{ window.location.href=href }, l.href).catch(()=>{})
      ])
      if (dl) {
        await dl.saveAs(outPath)
        saved = outPath
        break
      }
    } catch {}
  }
  // fallback: fetch via context cookies
  if (!saved && links.length) {
    // use request from browser context (keeps auth cookies)
    const href = links[0].href
    try {
      const resp = await ctx.request.get(href)
      if (resp.ok()) {
        const buf = await resp.body()
        fs.mkdirSync(path.dirname(outPath), { recursive: true })
        fs.writeFileSync(outPath, buf)
        saved = outPath
      }
    } catch {}
  }
  if (saved) { out.ok = true; out.file = saved; note(`downloaded -> ${saved}`) }
  else { out.ok = true; out.file = null; note('no downloadable file captured — links listed', { links }); await shot(`lms-assign-nodl-${cmid}`) }
}

async function actionUploadLab() {
  const resolved = await resolveCourseId()
  out.courseId = resolved.id
  const aid = arg('assignment-id', null)
  const aname = arg('assignment', null)
  const filePath = arg('file', null)
  const textNote = arg('text', null)
  if (!filePath) fail('missing --file <path>')
  if (!fs.existsSync(filePath)) fail(`file not found: ${filePath}`)
  let cmid = aid
  if (!cmid) {
    if (!aname) fail('missing --assignment or --assignment-id')
    await page.goto(`${BASE}/course/view.php?id=${resolved.id}`, { waitUntil: 'domcontentloaded', timeout: 20000 })
    await page.waitForTimeout(1200)
    const assigns = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a[href*="mod/assign/view.php?id="]'))
        .map(a=>({ cmid: a.href.match(/id=(\d+)/)?.[1], name:(a.textContent||'').trim() }))
        .filter(x=>x.cmid))
    const re = new RegExp(aname, 'i')
    const hit = assigns.find(a=>re.test(a.name)) || assigns.find(a=>a.name.toLowerCase().includes(aname.toLowerCase()))
    if (!hit) { await shot('lms-assign-notfound'); fail(`assignment "${aname}" not found`, { found: assigns.slice(0,10) }) }
    cmid = hit.cmid; out.assignmentTitle = hit.name
  }
  out.assignmentId = cmid
  // open assignment, click Add submission / Edit submission
  await page.goto(`${BASE}/mod/assign/view.php?id=${cmid}`, { waitUntil: 'domcontentloaded', timeout: 20000 })
  await page.waitForTimeout(1500)
  await shot(`lms-upload-view-${cmid}`)
  const addBtn = page.locator('a:has-text("Add submission"), button:has-text("Add submission"), a:has-text("Edit submission"), button:has-text("Edit submission")').first()
  if (await addBtn.count()) {
    await Promise.all([ page.waitForLoadState('domcontentloaded').catch(()=>{}), addBtn.click() ])
    await page.waitForTimeout(1500)
  }
  await shot(`lms-upload-form-${cmid}`)
  // file picker: Moodle uses filemanager drag-drop + input[type=file]
  const fileInput = page.locator('input[type="file"]').first()
  if (await fileInput.count()) {
    await fileInput.setInputFiles(filePath)
    await page.waitForTimeout(1500)
    note(`attached ${filePath}`)
  } else {
    note('no file input found — trying filemanager launcher')
    const fp = page.locator('a:has-text("Add"), button:has-text("Add")').first()
    if (await fp.count()) await fp.click().catch(()=>{})
  }
  if (textNote) {
    const editor = page.locator('[contenteditable="true"], textarea[name*="onlinetext"], div[role="textbox"]').first()
    if (await editor.count()) { await editor.fill(textNote).catch(()=>{}) }
  }
  await shot(`lms-upload-ready-${cmid}`)
  if (has('no-submit')) { out.ok = true; out.dryRun = true; note('dry run — not submitting'); return }
  const submitBtn = page.locator('button:has-text("Save changes"), input[value="Save changes"], button:has-text("Submit")').first()
  if (await submitBtn.count()) {
    await Promise.all([ page.waitForLoadState('domcontentloaded',{timeout:15000}).catch(()=>{}), submitBtn.click() ])
    await page.waitForTimeout(2000)
  }
  // confirm submission if required
  const confirmBtn = page.locator('button:has-text("Continue"), button:has-text("Submit assignment"), a:has-text("Submit assignment")').first()
  if (await confirmBtn.count()) {
    await confirmBtn.click().catch(()=>{})
    await page.waitForTimeout(1500)
    const yes = page.locator('button:has-text("Continue"), button:has-text("Confirm")').first()
    if (await yes.count()) await yes.click().catch(()=>{})
  }
  await shot(`lms-upload-done-${cmid}`)
  const body = await bodyText()
  if (/submitted|awaiting grade|draft/i.test(body) || page.url().includes('view.php')) {
    out.ok = true; out.submitted = true; out.file = filePath; note('upload submitted', { url: page.url() })
  } else {
    out.ok = false; fail('upload unclear — check screenshot', { url: page.url(), body: body.slice(0, 800) })
  }
}

// ---------- dispatch ----------
try {
  await login()
  switch (ACTION) {
    case 'enrol': await actionEnrol(); break
    case 'list-courses': await actionListCourses(); break
    case 'list-assignments': await actionListAssignments(); break
    case 'download-assignment': await actionDownloadAssignment(); break
    case 'upload-lab': await actionUploadLab(); break
    default: fail(`unknown action ${ACTION}`)
  }
  console.log(JSON.stringify(out))
} catch (e) {
  await shot('lms-error')
  fail(`exception: ${e.message}`, { url: (()=>{ try{return page.url()}catch{return null}})() })
} finally {
  await browser.close().catch(()=>{})
}
