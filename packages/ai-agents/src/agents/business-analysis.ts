import { z } from 'zod'
import { generateValidated } from '../../../ai-core/src/index.ts'
import { getAgentSystemPrompt } from '../prompts/registry.ts'
import { sanitizeUntrustedText } from '../policies/guardrails.ts'
import { resolveAgentThinkingProfile } from '../policies/thinking.ts'
import type { AgentContext } from '../types.ts'

const CURRENCY_CODES = new Set([
  'USD', 'INR', 'AED', 'GBP', 'CHF', 'EUR', 'CAD', 'AUD', 'SGD', 'NZD',
  'JPY', 'CNY', 'HKD', 'SAR', 'QAR', 'KWD', 'BHD', 'OMR', 'ZAR', 'MYR',
  'THB', 'IDR', 'PHP', 'PKR', 'BDT', 'NPR', 'LKR',
])

const currencySchema = z.string().trim().toUpperCase().refine(code => CURRENCY_CODES.has(code), {
  message: 'Unsupported currency code.',
})

function measureStructuredData(value: unknown, state: { size: number; keys: number; nodes: number }, depth: number, seen: WeakSet<object>): boolean {
  if (depth > 6 || state.nodes > 1500) return false
  state.nodes += 1
  if (typeof value === 'string') {
    state.size += value.length
    return true
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || value === undefined) {
    state.size += 16
    return true
  }
  if (typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) {
    if (value.length > 100) return false
    for (const item of value) if (!measureStructuredData(item, state, depth + 1, seen)) return false
    return true
  }
  const entries = Object.entries(value as Record<string, unknown>)
  state.keys += entries.length
  if (state.keys > 500) return false
  for (const [key, item] of entries) {
    state.size += key.length
    if (!measureStructuredData(item, state, depth + 1, seen)) return false
  }
  return true
}

export const businessAnalysisInputSchema = z.object({
  businessName: z.string().trim().min(1).max(200),
  industry: z.string().max(160).default('General Business'),
  websiteUrl: z.string().max(2048).optional(),
  websiteText: z.string().max(50_000).default(''),
  headings: z.array(z.string().max(300)).max(100).default([]),
  bookingLinks: z.array(z.string().max(2048)).max(30).default([]),
  structuredData: z.array(z.record(z.string().max(200), z.unknown())).max(20).default([]),
  documentTexts: z.array(z.object({
    title: z.string().max(300),
    content: z.string().max(12_000),
  })).max(30).default([]),
  currency: currencySchema.optional(),
}).superRefine((input, issueContext) => {
  const structured = { size: 0, keys: 0, nodes: 0 }
  for (const item of input.structuredData) {
    if (!measureStructuredData(item, structured, 0, new WeakSet())) {
      issueContext.addIssue({
        code: 'custom',
        path: ['structuredData'],
        message: 'Structured data exceeds the supported nesting, key, or node limit.',
      })
      break
    }
  }
  const totalSize =
    input.businessName.length +
    input.industry.length +
    (input.websiteUrl?.length ?? 0) +
    input.websiteText.length +
    input.headings.reduce((sum, value) => sum + value.length, 0) +
    input.bookingLinks.reduce((sum, value) => sum + value.length, 0) +
    input.documentTexts.reduce((sum, doc) => sum + doc.title.length + doc.content.length, 0) +
    structured.size
  if (totalSize > 100_000) {
    issueContext.addIssue({
      code: 'custom',
      message: 'Business analysis input exceeds the 100,000-character aggregate limit.',
    })
  }
})

export const businessAnalysisOutputSchema = z.object({
  business_name: z.string().optional(),
  industry: z.string().optional(),
  location: z.string().optional(),
  business_hours: z.string().optional(),
  timezone: z.string().optional(),
  brand_tone: z.string().optional(),
  extracted_summary: z.string().optional(),
  offerings: z.array(z.string()),
  currency: currencySchema.optional(),
  minimum_budget: z.number().min(0).optional(),
  target_audience: z.string(),
  target_locations: z.array(z.string()).default([]),
  pricing_notes: z.string(),
  suggested_questions: z.array(z.string()),
  booking_url: z.string().optional(),
  missing_information: z.array(z.string()),
  conflicts: z.array(z.string()),
  requires_client_approval: z.literal(true),
  confidence: z.number().min(0).max(1),
  error_code: z.enum(['PROVIDER_ERROR', 'INVALID_OUTPUT']).optional(),
})
const businessAnalysisLlmOutputSchema = businessAnalysisOutputSchema.omit({ error_code: true })

export type BusinessAnalysisInput = z.input<typeof businessAnalysisInputSchema>
export type BusinessAnalysisOutput = z.infer<typeof businessAnalysisOutputSchema>

function inferIndustryFromText(text: string, fallback: string): string {
  const lower = text.toLowerCase()
  if (/\b(ai growth|lead capture|ai funnel|ai receptionist|saas|software|platform|api|cloud|b2b|crm|automation)\b/.test(lower)) {
    return /\b(ai growth|lead capture|ai funnel|ai receptionist)\b/.test(lower)
      ? 'AI Growth Systems & Lead Automation'
      : 'B2B SaaS & Software'
  }
  if (/\b(real estate|villa|penthouse|brokerage|properties|mls|realtor)\b/.test(lower)) return 'Luxury Real Estate & Brokerage'
  if (/\b(dental|clinic|patient|medical|orthodontic|implant|dermatolog|medspa)\b/.test(lower)) return 'Healthcare & Medical Aesthetics'
  if (/\b(law|legal|attorney|consulting|advisory|accounting|agency)\b/.test(lower)) return 'Professional Services & Consulting'
  if (/\b(university|admissions|tutoring|academy|course|education)\b/.test(lower)) return 'Education & Training'
  return fallback
}

function isValidCurrency(value: unknown): value is string {
  return typeof value === 'string' && CURRENCY_CODES.has(value.trim().toUpperCase())
}

function inferCurrencyFromStructured(structured: Array<Record<string, unknown>>): string | undefined {
  const pending: unknown[] = [...structured]
  let visited = 0
  while (pending.length > 0 && visited < 1500) {
    const current = pending.pop()
    visited += 1
    if (!current || typeof current !== 'object') continue
    if (Array.isArray(current)) {
      pending.push(...current.slice(0, 100))
      continue
    }
    for (const [key, value] of Object.entries(current as Record<string, unknown>)) {
      if (/^(priceCurrency|currency)$/i.test(key) && isValidCurrency(value)) return value.trim().toUpperCase()
      if (value && typeof value === 'object') pending.push(value)
    }
  }
  return undefined
}

function inferCurrencyFromText(text: string, explicit?: string): string | undefined {
  if (explicit && isValidCurrency(explicit)) return explicit.toUpperCase()
  const codeMatch = text.match(/\b(USD|INR|AED|GBP|CHF|EUR|CAD|AUD|SGD|NZD|JPY|CNY|HKD|SAR|QAR|KWD|BHD|OMR|ZAR|MYR|THB|IDR|PHP|PKR|BDT|NPR|LKR)\b/i)
  if (codeMatch) return codeMatch[1].toUpperCase()
  if (/₹/.test(text)) return 'INR'
  if (/£/.test(text) && /\b(?:united kingdom|england|scotland|wales|uk|gbp)\b/i.test(text)) return 'GBP'
  return undefined
}

export function inferMinimumBudgetFromText(text: string, trustedCurrency?: string): number | undefined {
  const code = trustedCurrency?.toUpperCase()
  const currencyMatcher = code ? new RegExp(`(?:\\b${code}\\b\\s*|${code === 'INR' ? '₹' : code === 'GBP' ? '£' : code === 'USD' ? '\\$' : '(?!)'}\\s*)(\\d[\\d,]*(?:\\.\\d+)?)\\s*(million|m|k|thousand)?\\b`, 'i') : undefined
  const explicitCodeMatcher = /(?:\b(?:USD|INR|AED|GBP|CHF|EUR|CAD|AUD|SGD|NZD|JPY|CNY|HKD|SAR|QAR|KWD|BHD|OMR|ZAR|MYR|THB|IDR|PHP|PKR|BDT|NPR|LKR)\b\s*|₹\s*|£\s*)(\d[\d,]*(?:\.\d+)?)\s*(million|m|k|thousand)?\b/i
  const match = (code ? text.match(currencyMatcher!) : null) ?? text.match(explicitCodeMatcher)
  if (!match) return undefined
  const amount = Number(match[1].replace(/,/g, ''))
  if (!Number.isFinite(amount)) return undefined
  const unit = match[2]?.toLowerCase()
  const multiplier = unit === 'million' || unit === 'm' ? 1_000_000 : unit === 'thousand' || unit === 'k' ? 1_000 : 1
  return Math.round(amount * multiplier)
}

export function validateBookingUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return undefined
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (!host || host === 'localhost' || host.endsWith('.localhost')) return undefined
    if (host === '::' || host === '::1' || /^(?:fc|fd|fe[89ab])/i.test(host)) return undefined
    // Reject IPv4-mapped IPv6 literals; their address may encode a private IPv4 target.
    if (host.startsWith('::ffff:')) return undefined
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
    if (ipv4) {
      const octets = ipv4.slice(1).map(Number)
      if (octets.some(part => part > 255)) return undefined
      const [a, b] = octets
      if (
        a === 0 || a === 10 || a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224
      ) return undefined
    }
    return url.toString()
  } catch {
    return undefined
  }
}

function sanitizeStructuredData(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return sanitizeUntrustedText(value, 4000)
  if (Array.isArray(value)) return value.map(item => sanitizeStructuredData(item, depth + 1))
  if (value && typeof value === 'object' && depth <= 6) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        sanitizeUntrustedText(key, 200),
        sanitizeStructuredData(item, depth + 1),
      ])
    )
  }
  return value
}

function extractLocationFromStructured(structured: Array<Record<string, unknown>>, text: string): string | undefined {
  for (const item of structured) {
    const area = item.areaServed
    if (typeof area === 'string' && area.trim()) return area.trim()
    const addr = item.address as Record<string, unknown> | undefined
    if (addr && typeof addr === 'object') {
      const parts = [addr.addressLocality, addr.addressRegion, addr.addressCountry].filter(v => typeof v === 'string' && v.trim())
      if (parts.length > 0) return parts.join(', ')
    }
  }
  const locMatch = text.match(/\b(?:located in|serving|based in|headquartered in)\s+([A-Z][A-Za-z\s,]{3,45})/i)
  return locMatch?.[1]?.trim()
}

function extractHoursFromStructured(structured: Array<Record<string, unknown>>, text: string): string | undefined {
  for (const item of structured) {
    if (typeof item.openingHours === 'string' && item.openingHours.trim()) return item.openingHours.trim()
  }
  const hrsMatch = text.match(/\b(?:Mon(?:day)?\s*[-–]\s*(?:Fri|Sat|Sun)(?:day)?[^.\n]{0,40})/i)
  return hrsMatch?.[0]?.trim()
}

export function inferTimezoneFromLocation(location?: string, text = ''): { timezone: string; tzLabel: string; defaultHours: string } | undefined {
  const hay = `${location ?? ''} ${text}`.toLowerCase()
  if (/\b(india|tamil nadu|coimbatore|chennai|bengaluru|bangalore|mumbai|delhi|hyderabad|pune|kolkata|karnataka|maharashtra|ist)\b/i.test(hay)) {
    return { timezone: 'Asia/Kolkata', tzLabel: 'IST', defaultHours: 'Mon–Sat, 9:30 AM – 6:30 PM IST' }
  }
  if (/\b(dubai|abu dhabi|uae|united arab emirates|sharjah)\b/i.test(hay)) {
    return { timezone: 'Asia/Dubai', tzLabel: 'GST', defaultHours: 'Sun–Thu, 9:00 AM – 6:00 PM GST' }
  }
  if (/\b(london|manchester|birmingham|united kingdom|england|scotland|uk)\b/i.test(hay)) {
    return { timezone: 'Europe/London', tzLabel: 'GMT', defaultHours: 'Mon–Fri, 9:00 AM – 6:00 PM GMT' }
  }
  if (/\b(singapore)\b/i.test(hay)) {
    return { timezone: 'Asia/Singapore', tzLabel: 'SGT', defaultHours: 'Mon–Fri, 9:00 AM – 6:00 PM SGT' }
  }
  if (/\b(sydney|melbourne|brisbane|australia)\b/i.test(hay)) {
    return { timezone: 'Australia/Sydney', tzLabel: 'AEST', defaultHours: 'Mon–Fri, 9:00 AM – 5:30 PM AEST' }
  }
  if (/\b(toronto|vancouver|montreal|canada)\b/i.test(hay)) {
    return { timezone: 'America/Toronto', tzLabel: 'EST', defaultHours: 'Mon–Fri, 9:00 AM – 5:30 PM EST' }
  }
  if (/\b(california|san francisco|los angeles|seattle|oregon|pst|pdt)\b/i.test(hay)) {
    return { timezone: 'America/Los_Angeles', tzLabel: 'PST', defaultHours: 'Mon–Fri, 9:00 AM – 6:00 PM PST' }
  }
  if (/\b(texas|austin|dallas|chicago|illinois|cst|cdt)\b/i.test(hay)) {
    return { timezone: 'America/Chicago', tzLabel: 'CST', defaultHours: 'Mon–Fri, 9:00 AM – 6:00 PM CST' }
  }
  if (/\b(new york|miami|florida|boston|atlanta|united states|usa|est|edt)\b/i.test(hay)) {
    return { timezone: 'America/New_York', tzLabel: 'EST', defaultHours: 'Mon–Fri, 9:00 AM – 6:00 PM EST' }
  }
  return undefined
}

function reconcileLocationAndTimezone(
  output: BusinessAnalysisOutput,
  fallbackIndustry: string,
  siteText: string,
  trustedCurrency?: string
): BusinessAnalysisOutput {
  const geo = inferTimezoneFromLocation(output.location, siteText.slice(0, 1200))
  const timezone = geo?.timezone || output.timezone?.trim() || 'UTC'

  let businessHours = output.business_hours?.trim() || ''
  if (!businessHours) {
    businessHours = geo?.defaultHours || 'Mon–Fri, 9:00 AM – 6:00 PM'
  } else if (geo && /\b(EST|EDT|PST|PDT|CST|CDT|GMT|IST|GST|SGT|AEST)\b/i.test(businessHours) && !new RegExp(`\\b${geo.tzLabel}\\b`, 'i').test(businessHours)) {
    businessHours = businessHours.replace(/\b(EST|EDT|PST|PDT|CST|CDT|GMT|IST|GST|SGT|AEST)\b/gi, geo.tzLabel)
  }

  return {
    ...output,
    industry: output.industry?.trim() || fallbackIndustry,
    timezone,
    business_hours: businessHours,
    brand_tone: output.brand_tone?.trim() || 'Clear, consultative, and responsive',
    currency: trustedCurrency,
    minimum_budget: trustedCurrency ? output.minimum_budget : undefined,
    pricing_notes: trustedCurrency
      ? output.pricing_notes.replace(/\$/g, trustedCurrency === 'USD' ? '$' : `${trustedCurrency} `)
      : 'Pricing details and currency require confirmation before publishing.',
    booking_url: validateBookingUrl(output.booking_url),
    requires_client_approval: true,
  }
}

export async function runBusinessAnalysisAgent(
  ctx: AgentContext,
  rawInput: BusinessAnalysisInput
): Promise<{ output: BusinessAnalysisOutput; validationStatus: 'validated' | 'fallback'; inputTokens: number; outputTokens: number }> {
  const input = businessAnalysisInputSchema.parse(rawInput)
  const sanitizedBusinessName = sanitizeUntrustedText(input.businessName, 200)
  const sanitizedIndustry = sanitizeUntrustedText(input.industry, 160)
  const sanitizedWebsiteUrl = input.websiteUrl ? sanitizeUntrustedText(input.websiteUrl, 2048) : undefined
  const sanitizedBookingLinks = input.bookingLinks
    .map(link => sanitizeUntrustedText(link, 2048))
    .map(validateBookingUrl)
    .filter((link): link is string => Boolean(link))
  const sanitizedStructuredData = input.structuredData.map(item => sanitizeStructuredData(item) as Record<string, unknown>)
  const sanitizedDocs = input.documentTexts.map(d => ({
    title: sanitizeUntrustedText(d.title, 300),
    content: sanitizeUntrustedText(d.content, 12_000),
  }))
  const sanitizedSite = sanitizeUntrustedText(input.websiteText, 6000)
  const sanitizedHeadings = input.headings.map(h => sanitizeUntrustedText(h, 200)).filter(Boolean)
  const combinedText = [sanitizedHeadings.join('. '), sanitizedSite].filter(Boolean).join('\n')
  const inferredIndustry = inferIndustryFromText(combinedText, sanitizedIndustry)
  const trustedCurrency = input.currency ??
    inferCurrencyFromStructured(sanitizedStructuredData) ??
    inferCurrencyFromText(combinedText)

  let errorCode: 'PROVIDER_ERROR' | 'INVALID_OUTPUT' | undefined
  if (ctx.provider) {
    try {
      const res = await generateValidated(ctx.provider, {
        model: ctx.model,
        systemPrompt: getAgentSystemPrompt('business-analysis'),
        input: {
          businessName: sanitizedBusinessName,
          industry: inferredIndustry,
          websiteUrl: sanitizedWebsiteUrl,
          websiteText: sanitizedSite,
          headings: sanitizedHeadings,
          bookingLinks: sanitizedBookingLinks,
          structuredData: sanitizedStructuredData,
          documentTexts: sanitizedDocs,
          currency: trustedCurrency,
        },
        outputSchema: businessAnalysisLlmOutputSchema,
        timeoutMs: 25000,
        maxRetries: 1,
        thinking: ctx.thinkingProfile ?? resolveAgentThinkingProfile('business-analysis', ctx, input),
      })
      return {
        output: reconcileLocationAndTimezone(res.output, inferredIndustry, combinedText, trustedCurrency),
        validationStatus: 'validated',
        inputTokens: res.inputTokens ?? 0,
        outputTokens: res.outputTokens ?? 0,
      }
    } catch (error) {
      // Fall through to deterministic extraction
      errorCode = error instanceof z.ZodError ? 'INVALID_OUTPUT' : 'PROVIDER_ERROR'
    }
  }

  const inferredBudget = inferMinimumBudgetFromText(combinedText, trustedCurrency)
  const inferredBookingUrl = sanitizedBookingLinks[0]
  const inferredLocation = extractLocationFromStructured(sanitizedStructuredData, combinedText)
  const geo = inferTimezoneFromLocation(inferredLocation, combinedText.slice(0, 1200))
  const inferredHours = extractHoursFromStructured(sanitizedStructuredData, combinedText) || geo?.defaultHours

  const missing: string[] = [
    'Qualification rules, AI restrictions & compliance guardrails (must be defined by human team)',
  ]
  if (!sanitizedSite && sanitizedDocs.length === 0) missing.push('Website content or supporting documents')
  if (!inferredBookingUrl) missing.push('Calendar or booking link')
  if (inferredBudget === undefined) missing.push('Minimum budget / eligibility threshold')

  const extractedOfferings = Array.from(new Set(
    sanitizedHeadings
      .filter(h => h.length >= 4 && h.length <= 80 && !/^(home|about|contact|menu|login|sign in)$/i.test(h))
  )).slice(0, 6)

  const offerings = extractedOfferings.length > 0
    ? extractedOfferings
    : [`${input.businessName} Core Consultation`, `${inferredIndustry} Service Package`]

  const summary = sanitizedSite
    ? sanitizedSite.slice(0, 480) + (sanitizedSite.length > 480 ? '…' : '')
    : `Analyzed ${sanitizedBusinessName} (${inferredIndustry}).`

  const rawOutput: BusinessAnalysisOutput = {
    business_name: sanitizedBusinessName,
    industry: inferredIndustry,
    location: inferredLocation || 'Primary Service Area (Confirm location)',
    business_hours: inferredHours || 'Mon–Fri, 9:00 AM – 6:00 PM',
    timezone: geo?.timezone || 'UTC',
    brand_tone: 'Consultative, clear, and responsive',
    extracted_summary: summary,
    offerings,
    currency: trustedCurrency,
    minimum_budget: inferredBudget,
    target_audience: `Prospective ${inferredIndustry} clients seeking ${offerings.slice(0, 2).join(' and ')}.`,
    target_locations: inferredLocation ? [inferredLocation] : [],
    pricing_notes: inferredBudget !== undefined && trustedCurrency
      ? `Detected pricing/budget signal around ${trustedCurrency === 'USD' ? '$' : `${trustedCurrency} `}${inferredBudget.toLocaleString()} from website content; confirm exact tiers before publishing.`
      : 'Pricing details and currency require confirmation before publishing.',
    suggested_questions: [
      'What specific service or outcome are you looking for?',
      'What is your target timeline to get started?',
      'What budget range have you allocated for this?',
    ],
    booking_url: inferredBookingUrl || undefined,
    missing_information: missing,
    conflicts: [],
    requires_client_approval: true,
    confidence: sanitizedSite || sanitizedDocs.length > 0 ? 0.84 : 0.58,
    ...(errorCode ? { error_code: errorCode } : {}),
  }

  return {
    output: reconcileLocationAndTimezone(rawOutput, inferredIndustry, combinedText, trustedCurrency),
    validationStatus: 'fallback',
    inputTokens: 0,
    outputTokens: 0,
  }
}
