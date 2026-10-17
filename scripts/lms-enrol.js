// lms-enrol.js — enrol into a NUST LMS (Moodle) course with a self-enrolment key.
//
// Usage:
//   LMS_USER=<u> LMS_PASS=<p> node scripts/lms-enrol.js \
//     --course "Large Language Model" --match "2K23-BSCS" --key 075948162
//
//   --course     search term for course/search.php (e.g. "HU-202", "Pakistan Studies")
//   --course-id  skip search, use enrol/index.php?id=N directly
//   --match      regex to prefer a section among search hits (e.g. "2K23-BSCS|BSCS2023")
//   --try-all    try the key on every search hit until one accepts (max 8)
//   --key        enrolment key (required)
//   --shots      screenshot dir (default: workspace)
//   --no-submit  stop before clicking submit (dry run)
//
// Credentials come ONLY from env vars — never CLI args (they'd land in logs).
// Prints a single JSON result line to stdout; screenshots land in --shots.
//
// Site notes (learned the hard way, Sep 2026):
//  - login: input#username / input#password / #loginbtn — there is a hidden
//    guest form with duplicate input[name=username]; always use the #ids.
//  - enrol page enrol/index.php?id=N: if already enrolled it redirects to
//    /course/view.php?id=N. Otherwise shows an "Enrol me" button.
//  - "Enrol me" opens a JS modal containing input[name=enrolpassword] with a
//    RANDOMIZED id — fill via the visible modal's input, click the modal's own
//    "Enrol me" button (next to Cancel).
//  - wrong key: modal stays open showing "Incorrect enrolment key".
//  - success: navigates to /course/view.php?id=N.
//  - courses exist per program/batch section (e.g. "... 2K23-BSCS-13") — the
//    same key only works on the student's own section, so --match matters.

import { chromium } from 'playwright'
import fs from 'node:fs'
import path from 'node:path'

const BASE = 'https://lms.nust.edu.pk'

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const has = (name) => process.argv.includes(`--${name}`)

const USER = process.env.LMS_USER
const PASS = process.env.LMS_PASS
const COURSE = arg('course', null)
const COURSE_ID = arg('course-id', null)
const MATCH = arg('match', null)
const TRY_ALL = has('try-all')
const KEY = arg('key', null)
const SHOTS = arg('shots', 'workspace')
const DRY = has('no-submit')

const out = { ok: false, steps: [] }
const note = (s, extra = {}) => { out.steps.push({ s, ...extra }); console.error('•', s) }
function fail(msg, extra = {}) {
  out.error = msg; Object.assign(out, extra)
  console.log(JSON.stringify(out)); process.exit(1)
}

if (!USER || !PASS) fail('missing LMS_USER/LMS_PASS env vars')
if (!KEY) fail('missing --key')
if (!COURSE && !COURSE_ID) fail('missing --course or --course-id')

fs.mkdirSync(SHOTS, { recursive: true })

const browser = await chromium.launch({ ...(process.env.SANGI_ISOLATED === '1' ? { proxy: { server: 'http://127.0.0.1:3128' } } : {}),
  headless: true,
  // bundled headless shell lacks system libs on this box; use system chromium
  executablePath: process.env.BROWSER_EXECUTABLE_PATH || (process.env.SANGI_ISOLATED === '1' ? undefined : '/snap/bin/chromium'),
})
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage()
const shot = async (name) => {
  const p = path.join(SHOTS, `${name}.png`)
  await page.screenshot({ path: p }).catch(() => {})
  return p
}
const bodyText = () => page.evaluate(() => document.body?.innerText?.slice(0, 4000) || '')

async function login() {
  // the theme sometimes drops the filled password or stalls the submit —
  // retry the whole form up to 3 times before giving up
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.goto(`${BASE}/login/index.php`, { waitUntil: 'domcontentloaded', timeout: 20000 })
    if (page.url().includes('/my/')) break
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

async function searchCourses(query) {
  await page.goto(`${BASE}/course/search.php?search=${encodeURIComponent(query)}`,
    { waitUntil: 'domcontentloaded', timeout: 20000 })
  await page.waitForTimeout(1200)
  const links = await page.evaluate(() =>
    Array.from(document.querySelectorAll('a[href*="course/view.php?id="]'))
      .map(a => ({ id: a.href.match(/id=(\d+)/)?.[1], text: a.textContent.trim() }))
      .filter(l => l.id && l.text))
  const seen = new Set()
  return links.filter(l => l.text.length > 5 && !seen.has(l.id) && seen.add(l.id))
}

// try the key on one course id. returns 'enrolled' | 'already' | 'rejected' | 'no-enrol'
async function tryEnrol(courseId) {
  try {
    await page.goto(`${BASE}/enrol/index.php?id=${courseId}`,
      { waitUntil: 'domcontentloaded', timeout: 20000 })
  } catch (e) {
    // nav can abort if a modal/beforeunload is hanging — reload once
    note(`  nav issue on ${courseId}: ${e.message.split('\n')[0]}`)
    await page.goto(`${BASE}/enrol/index.php?id=${courseId}`,
      { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {})
  }
  await page.waitForTimeout(2000)

  if (page.url().includes('/course/view.php')) return 'already'

  const enrolBtn = page.locator('button:has-text("Enrol me"), input[value="Enrol me"]').first()
  if (!(await enrolBtn.count())) {
    const body = await bodyText()
    if (/already enrolled|enrolled in this course/i.test(body)) return 'already'
    return 'no-enrol'
  }
  await Promise.all([
    page.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {}),
    enrolBtn.click(),
  ])
  await page.waitForTimeout(2500)

  // the key field may appear inside a JS modal OR inline after a form POST —
  // wait for any visible enrolpassword input (id is randomized)
  const keyInput = page.locator('input[name="enrolpassword"]:visible').first()
  try {
    await keyInput.waitFor({ state: 'visible', timeout: 12000 })
  } catch {
    await shot(`lms-no-keyfield-${courseId}`)
    return 'no-enrol'
  }
  await shot(`lms-key-dialog-${courseId}`)
  await keyInput.fill(KEY)
  await keyInput.dispatchEvent('input')

  if (DRY) return 'dry'

  // submit inside the same container (modal/form) as the field we just filled
  const container = keyInput.locator(
    'xpath=ancestor::*[self::form or contains(@class,"modal") or @role="dialog"][1]')
  let clicked = false
  for (const cand of [
    container.locator('button:has-text("Enrol me")'),
    container.locator('input[type="submit"]'),
  ]) {
    if (await cand.count()) { await cand.first().click(); clicked = true; break }
  }
  if (!clicked) await keyInput.press('Enter')

  // success navigation can lag — the modal lingers while Moodle processes.
  // wait up to 15s for /course/view.php before judging
  await page.waitForURL('**/course/view.php**', { timeout: 15000 }).catch(() => {})
  if (page.url().includes('/course/view.php')) return 'enrolled'
  await page.waitForTimeout(2000)
  if (page.url().includes('/course/view.php')) return 'enrolled'
  const body = await bodyText()
  if (/incorrect enrolment key/i.test(body)) return 'rejected'
  if (/already enrolled/i.test(body)) return 'already'
  await shot(`lms-unclear-${courseId}`)
  return 'unclear'
}

try {
  await login()

  // resolve candidate course ids
  let candidates = []
  if (COURSE_ID) {
    candidates = [{ id: COURSE_ID, text: null }]
  } else {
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

  // attempt enrolment
  for (const c of candidates) {
    note(`trying course id ${c.id}${c.text ? ` (${c.text})` : ''}`)
    const r = await tryEnrol(c.id)
    out.courseId = c.id
    if (c.text) out.courseTitle = c.text
    if (r === 'enrolled') {
      out.ok = true; out.enrolled = true
      await shot('lms-enrolled')
      note('ENROLLED', { url: page.url() })
      break
    }
    if (r === 'already') {
      out.ok = true; out.alreadyEnrolled = true
      await shot('lms-already-enrolled')
      note('already enrolled')
      break
    }
    if (r === 'dry') {
      out.ok = true; out.dryRun = true
      note('dry run — key filled, not submitted')
      break
    }
    note(`  -> ${r}`)
    out.attempts = [...(out.attempts || []), { id: c.id, text: c.text, result: r }]
  }

  if (!out.ok) {
    await shot('lms-failed')
    fail('key rejected by every candidate section', { attempts: out.attempts })
  }
  console.log(JSON.stringify(out))
} catch (e) {
  await shot('lms-error')
  fail(`exception: ${e.message}`, { url: page.url() })
} finally {
  await browser.close().catch(() => {})
}
