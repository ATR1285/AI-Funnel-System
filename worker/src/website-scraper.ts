export interface WebsiteScrapeResult {
  ok: boolean
  url: string
  engine: 'scrapfly' | 'scrapfly_local_fallback' | 'http_fallback' | 'fallback_preview'
  scrapflyInstalled: boolean
  siteName: string
  title: string
  description: string
  headings: string[]
  text: string
  emails: string[]
  phones: string[]
  bookingLinks: string[]
  structuredData: Array<Record<string, unknown>>
  error?: string
}

export interface ScraperEnv {
  SCRAPFLY_API_KEY?: string
  PYTHON_BIN?: string
}

const MAX_RESPONSE_BYTES = 200_000
const MAX_REDIRECTS = 4

function isBlockedIp(host: string): boolean {
  const value = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (value.includes(':')) {
    const unbracketed = value.replace(/^\[|\]$/g, '')
    if (unbracketed === '::' || unbracketed === '::1' ||
        /^(fc|fd)/.test(unbracketed) || /^fe[89ab]/.test(unbracketed) ||
        /^(ff|2001:db8:|2002:)/.test(unbracketed)) return true
    const mapped = unbracketed.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/)
    if (mapped) return isBlockedIp(mapped[1])
    const [leftRaw, rightRaw = ''] = unbracketed.split('::')
    const left = leftRaw ? leftRaw.split(':') : []
    const right = rightRaw ? rightRaw.split(':') : []
    const words = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    if (words.length === 8 && words.slice(0, 5).every(word => Number.parseInt(word || '0', 16) === 0)) {
      const mapped = Number.parseInt(words[5] || '0', 16) === 0xffff
      const compatible = Number.parseInt(words[5] || '0', 16) === 0
      if (mapped || compatible) {
        const high = Number.parseInt(words[6] || '0', 16)
        const low = Number.parseInt(words[7] || '0', 16)
        return isBlockedIp(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`)
      }
    }
    return false
  }
  const parts = value.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = parts
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 0) || (a === 192 && b === 2) ||
    (a === 192 && b === 88 && parts[2] === 99) ||
    (a === 198 && b === 51 && parts[2] === 100) ||
    (a === 203 && b === 0 && parts[2] === 113) ||
    a >= 224
}

async function validateScrapeUrl(raw: string): Promise<URL> {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error('Invalid website URL.') }
  if (url.protocol !== 'https:') throw new Error('Only HTTPS website URLs are allowed.')
  if (url.username || url.password) throw new Error('Website URLs cannot contain credentials.')
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
      host === 'metadata.google.internal' || host === 'metadata' || isBlockedIp(host)) {
    throw new Error('Private or metadata website targets are not allowed.')
  }
  const proc = globalThis as { process?: { getBuiltinModule?: (id: string) => any } }
  const dns = proc.process?.getBuiltinModule?.('node:dns/promises') as { lookup?: (host: string, opts: { all: true }) => Promise<Array<{ address: string }>> } | undefined
  if (dns?.lookup && !/^[\d.:a-f]+$/i.test(host)) {
    const addresses = await dns.lookup(host, { all: true })
    if (!addresses.length || addresses.some(({ address }) => isBlockedIp(address))) {
      throw new Error('Website hostname resolves to a private or metadata address.')
    }
  }
  return url
}

async function readBodyCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > MAX_RESPONSE_BYTES) throw new Error('Website response exceeds the size limit.')
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel()
      throw new Error('Website response exceeds the size limit.')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder().decode(bytes)
}

async function safeFetch(rawUrl: string, timeoutMs: number): Promise<{ response: Response; url: string }> {
  let url = await validateScrapeUrl(rawUrl)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'BuildicyBot/1.0' } })
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url: url.toString() }
    const location = response.headers.get('location')
    if (!location || hop === MAX_REDIRECTS) throw new Error('Website redirect limit exceeded.')
    url = await validateScrapeUrl(new URL(location, url).toString())
  }
  throw new Error('Website redirect limit exceeded.')
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;|&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
}

function extractTextFromHtml(
  rawHtml: string
): Pick<WebsiteScrapeResult, 'siteName' | 'title' | 'description' | 'headings' | 'text' | 'emails' | 'phones' | 'bookingLinks' | 'structuredData'> {
  const title = decodeHtmlEntities(rawHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, ' ').trim() ?? '')
  const description = decodeHtmlEntities(
    rawHtml.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1]?.trim() ??
    rawHtml.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i)?.[1]?.trim() ??
    rawHtml.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1]?.trim() ??
    ''
  )
  const siteName = decodeHtmlEntities(
    rawHtml.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i)?.[1]?.trim() ?? ''
  )

  const headings = Array.from(rawHtml.matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi))
    .map(m => decodeHtmlEntities(m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()))
    .filter(Boolean)
    .slice(0, 15)

  const links = Array.from(rawHtml.matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)).map(m => m[1])
  const bookingLinks = links
    .filter(l => /calendly\.com|cal\.com|acuityscheduling\.com|oncehub\.com|hubspot\.com\/meetings/i.test(l))
    .slice(0, 3)

  const structuredData: Array<Record<string, unknown>> = []
  for (const m of rawHtml.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim())
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object') structuredData.push(item as Record<string, unknown>)
        }
      } else if (parsed && typeof parsed === 'object') {
        structuredData.push(parsed as Record<string, unknown>)
      }
    } catch {
      // ignore malformed JSON-LD blocks
    }
  }

  const text = decodeHtmlEntities(
    rawHtml
      .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  ).slice(0, 12000)

  const emails = Array.from(new Set(text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [])).slice(0, 5)
  const phones = Array.from(new Set(text.match(/\+?\d[\d\s().-]{7,}\d/g) ?? [])).slice(0, 5)

  return {
    siteName: siteName.slice(0, 160),
    title: title.slice(0, 240),
    description: description.slice(0, 600),
    headings,
    text,
    emails,
    phones,
    bookingLinks,
    structuredData: structuredData.slice(0, 6),
  }
}

async function runEdgeScrapflyOrFetch(url: string, env: ScraperEnv): Promise<WebsiteScrapeResult> {
  if (env.SCRAPFLY_API_KEY) {
    try {
      const endpoint = `https://api.scrapfly.io/scrape?key=${encodeURIComponent(env.SCRAPFLY_API_KEY)}&url=${encodeURIComponent(url)}&asp=true&render_js=true`
      const res = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(15000) })
      if (res.ok) {
        const payload = JSON.parse(await readBodyCapped(res)) as { result?: { content?: string } }
        const html = payload.result?.content ?? ''
        const parsed = extractTextFromHtml(html)
        return {
          ok: true,
          url,
          engine: 'scrapfly',
          scrapflyInstalled: true,
          ...parsed,
        }
      }
    } catch {
      // Fall through to direct fetch
    }
  }

  try {
    const { response: res, url: finalUrl } = await safeFetch(url, 8000)
    if (res.ok) {
      if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('text/html')) throw new Error('Website response is not HTML.')
      const html = await readBodyCapped(res)
      const parsed = extractTextFromHtml(html)
      return {
        ok: true,
        url: finalUrl,
        engine: 'http_fallback',
        scrapflyInstalled: false,
        ...parsed,
      }
    }
  } catch (err) {
    return {
      ok: false,
      url,
      engine: 'fallback_preview',
      scrapflyInstalled: false,
      siteName: '',
      title: '',
      description: '',
      headings: [],
      text: '',
      emails: [],
      phones: [],
      bookingLinks: [],
      structuredData: [],
      error: err instanceof Error ? err.message : 'Unable to reach website',
    }
  }

  return {
    ok: false,
    url,
    engine: 'fallback_preview',
    scrapflyInstalled: false,
    siteName: '',
    title: '',
    description: '',
    headings: [],
    text: '',
    emails: [],
    phones: [],
    bookingLinks: [],
    structuredData: [],
  }
}

export async function scrapeWebsiteContent(url: string, env: ScraperEnv = {}): Promise<WebsiteScrapeResult> {
  try {
    await validateScrapeUrl(url)
  } catch (err) {
    return { ok: false, url, engine: 'fallback_preview', scrapflyInstalled: false, siteName: '', title: '', description: '', headings: [], text: '', emails: [], phones: [], bookingLinks: [], structuredData: [], error: err instanceof Error ? err.message : 'Invalid website URL.' }
  }

  const edgeResult = await runEdgeScrapflyOrFetch(url, env)
  if (edgeResult.ok) return edgeResult

  const hostname = (() => {
    try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url }
  })()

  return {
    ok: false,
    url,
    engine: 'fallback_preview',
    scrapflyInstalled: false,
    siteName: hostname,
    title: hostname,
    description: `Website ${url} queued for extraction.`,
    headings: [],
    text: `Website ${url} (${hostname}).`,
    emails: [],
    phones: [],
    bookingLinks: [],
    structuredData: [],
    error: edgeResult.error,
  }
}
