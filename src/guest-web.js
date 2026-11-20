import { load } from 'cheerio'

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36'
async function page(url) {
  const response = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw new Error(`search returned ${response.status}`)
  const length = Number(response.headers.get('content-length') || 0)
  if (length > 4_000_000) throw new Error('search response too large')
  const body = await response.text()
  if (body.length > 4_000_000) throw new Error('search response too large')
  return body
}

function directBingUrl(href) {
  try {
    const url = new URL(href)
    if (url.hostname.endsWith('bing.com') && url.pathname.startsWith('/ck/')) {
      const u = url.searchParams.get('u') || ''
      if (!u.startsWith('a1')) return ''
      return Buffer.from(u.slice(2), 'base64url').toString('utf8')
    }
    return href
  } catch { return '' }
}

export async function searchWeb(query) {
  const q = String(query || '').trim().slice(0, 300)
  if (!q) throw new Error('search needs a query')
  const $ = load(await page(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en`))
  const results = []
  $('li.b_algo').slice(0, 6).each((_, el) => {
    const a = $(el).find('h2 a').first()
    const url = directBingUrl(a.attr('href') || '')
    const title = a.text().trim()
    const snippet = $(el).find('.b_caption p').first().text().trim().slice(0, 500)
    if (title && /^https?:\/\//i.test(url)) results.push({ title, url, snippet })
  })
  if (!results.length) throw new Error('Web search did not return results')
  return results
}

export async function searchYoutube(query) {
  const q = String(query || '').trim().slice(0, 300)
  if (!q) throw new Error('song search needs a query')
  const html = await page(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`)
  const raw = html.match(/var ytInitialData\s*=\s*({.*?});<\/script>/s)?.[1]
  if (!raw) throw new Error('YouTube search did not return results')
  const data = JSON.parse(raw)
  const found = []
  const walk = (value) => {
    if (!value || found.length >= 10) return
    if (Array.isArray(value)) { for (const v of value) walk(v); return }
    if (typeof value !== 'object') return
    const video = value.videoRenderer
    if (video && /^[\w-]{11}$/.test(video.videoId || '')) {
      const title = (video.title?.runs || []).map((x) => x.text || '').join('')
      const channel = (video.ownerText?.runs || []).map((x) => x.text || '').join('')
      if (title) found.push({ title, channel, url: `https://www.youtube.com/watch?v=${video.videoId}` })
    }
    for (const child of Object.values(value)) walk(child)
  }
  walk(data)
  if (!found.length) throw new Error('YouTube search did not return results')
  return found.slice(0, 6)
}
