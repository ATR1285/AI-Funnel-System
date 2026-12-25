export type OptOutScope = 'none' | 'global' | 'email' | 'whatsapp'
export type OptOutConfidence = 'high' | 'ambiguous' | 'none'

export type OptOutClassification = {
  detected: boolean
  confidence: OptOutConfidence
  scope: OptOutScope
  reason: string
}

const NO_OPT_OUT: OptOutClassification = {
  detected: false,
  confidence: 'none',
  scope: 'none',
  reason: 'no_opt_out_intent',
}

// Explicit negations checked first so phrases like "Don't stop sending updates" are never suppressed.
const NEGATION_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(don'?t|do\s+not|never|no\s+need\s+to|please\s+don'?t|not\s+asking\s+to)\s+(stop|unsubscribe|opt[\s-]*out|remove\s+me)\b/i,
  /\b(keep|continue)\s+(sending|messaging|emailing|contacting|updating)\b/i,
]

// Exact standalone keywords treated as high-confidence global opt-outs after stripping punctuation.
const STANDALONE_GLOBAL_TOKENS = new Set<string>([
  'stop',
  'stop all',
  'stop please',
  'please stop',
  'unsubscribe',
  'unsubscribe me',
  'please unsubscribe',
  'opt out',
  'opt-out',
  'optout',
  'opt me out',
  'remove me',
  'band karo',
  'band kar do',
  'ruko',
  'nirthunga',
  'niruthunga',
  'बंद करो',
  'रुक जाओ',
  'நிறுத்துங்கள்',
])

// Channel-specific high-confidence opt-out patterns (checked before global patterns).
const EMAIL_OPT_OUT_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(stop|unsubscribe|opt[\s-]*out|remove\s+me|don'?t|do\s+not|no\s+more)\b[^.!?\n]{0,40}\b(emails?|e-mails?|mailing\s+list|newsletter)\b/i,
  /\b(emails?|e-mails?|mailing\s+list|newsletter)\b[^.!?\n]{0,30}\b(stop|unsubscribe|opt[\s-]*out|mat\s+bhejo|vendam|anupathinga)\b/i,
  /\b(email|e-mail)\s+(mat\s+bhejo|mat\s+karo|vendam|anupathinga|band\s+karo)\b/i,
]

const WHATSAPP_OPT_OUT_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(stop|unsubscribe|opt[\s-]*out|remove\s+me|don'?t|do\s+not|no\s+more)\b[^.!?\n]{0,40}\b(whatsapp|wa\s+messages?)\b/i,
  /\b(whatsapp|wa\s+messages?)\b[^.!?\n]{0,30}\b(stop|unsubscribe|opt[\s-]*out|mat\s+bhejo|vendam|anupathinga)\b/i,
  /\bwhatsapp\s+(mat\s+bhejo|mat\s+karo|vendam|anupathinga|band\s+karo)\b/i,
]

// High-confidence global opt-out patterns (English, Hindi/Hinglish, Tamil/Tanglish).
// Ordinary disinterest ("I'm not interested") and benign uses ("stop by", "bus stop") are excluded.
const GLOBAL_OPT_OUT_PATTERNS: ReadonlyArray<{ rx: RegExp; reason: string }> = [
  { rx: /\b(please\s+)?stop\s+(messaging|texting|contacting|calling|emailing|reaching\s+out|sending(\s+me)?\s+(messages?|texts?|updates?))\b/i, reason: 'explicit_global_stop_outreach' },
  { rx: /\b(do\s+not|don'?t|never)\s+(contact|message|text|reach\s+out\s+to)\s+me\b/i, reason: 'explicit_global_do_not_contact' },
  { rx: /\bremove\s+me\s+from\s+(your|the|this|all)\s+(contact\s+list|contacts|list|database|messages?)\b/i, reason: 'explicit_global_remove_from_list' },
  { rx: /\btake\s+me\s+off\s+(your|the|this)\s+(list|contacts|database)\b/i, reason: 'explicit_global_remove_from_list' },
  { rx: /\bunsubscribe\s+(me|from\s+all|from\s+everything)\b/i, reason: 'explicit_global_unsubscribe' },
  { rx: /\bopt\s*(me\s*)?out\b/i, reason: 'explicit_global_opt_out' },
  // Hindi / Hinglish (best-effort tested subset)
  { rx: /\b(mujhe\s+)?(message|msg|call|contact)\s+mat\s+(bhejo|karo|kijiye)\b/i, reason: 'hinglish_global_opt_out' },
  { rx: /\bmera\s+number\s+hata\s+(do|dijiye)\b/i, reason: 'hinglish_global_remove_number' },
  { rx: /\bunsubscribe\s+kar\s*(do|o|dijiye)\b/i, reason: 'hinglish_global_unsubscribe' },
  { rx: /(मैसेज|संदेश|कॉल|संपर्क)\s*मत\s*(भेजो|भेजिए|करो|कीजिए)/u, reason: 'hindi_global_opt_out' },
  // Tamil / Tanglish (best-effort tested subset)
  { rx: /\b(enaku|enakku)\s+(message|msg|call)\s+(vendam|venaam)\b/i, reason: 'tanglish_global_opt_out' },
  { rx: /\b(message|msg|call|contact)\s+(anupathinga|anuppadheenga|pannathinga|pannadheenga)\b/i, reason: 'tanglish_global_opt_out' },
  { rx: /\b(en\s+)?number\s+(delete|remove)\s+pannunga\b/i, reason: 'tanglish_global_remove_number' },
  { rx: /(மெசேஜ்|தகவல்)\s*(அனுப்பாதீங்க|அனுப்பாதீர்கள்|வேண்டாம்)/u, reason: 'tamil_global_opt_out' },
  { rx: /தொடர்பு\s*(கொள்ளாதீர்கள்|கொள்ளாதீங்க)/u, reason: 'tamil_global_opt_out' },
]

// Ambiguous / low-confidence signals: must NOT auto-set global opt-out,
// but should pause automated outreach pending review or clarification.
const AMBIGUOUS_PATTERNS: ReadonlyArray<{ rx: RegExp; reason: string }> = [
  { rx: /\bleave\s+me\s+alone\b/i, reason: 'ambiguous_leave_alone' },
  { rx: /\b(too\s+many|enough)\s+(messages?|texts?|emails?|notifications?)\b/i, reason: 'ambiguous_frequency_complaint' },
  { rx: /\bstop\s+(it|bothering\s+me|spamming|spam)\b/i, reason: 'ambiguous_stop_request' },
  { rx: /\b(don'?t|do\s+not)\s+spam(\s+me)?\b/i, reason: 'ambiguous_spam_complaint' },
  { rx: /\bquit\s+messaging\b/i, reason: 'ambiguous_quit_messaging' },
]

function normalizeMessage(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function stripOuterPunctuation(value: string): string {
  return value.replace(/^[\s"'`.,!?;:()\-–—]+|[\s"'`.,!?;:()\-–—]+$/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * Pure deterministic customer opt-out classifier.
 * Distinguishes global vs channel-specific opt-out requests, protects against
 * negations and benign phrases, and flags ambiguous intent for review.
 */
export function classifyOptOutIntent(rawMessage: string): OptOutClassification {
  if (typeof rawMessage !== 'string') {
    return { ...NO_OPT_OUT, reason: 'empty_message' }
  }
  const normalized = normalizeMessage(rawMessage)
  if (!normalized) {
    return { ...NO_OPT_OUT, reason: 'empty_message' }
  }

  // 1. Explicit negation check runs first
  for (const rx of NEGATION_PATTERNS) {
    if (rx.test(normalized)) {
      return {
        detected: false,
        confidence: 'none',
        scope: 'none',
        reason: 'negated_opt_out',
      }
    }
  }

  // 2. Standalone global opt-out token (e.g., "STOP", "UNSUBSCRIBE!!!")
  const stripped = stripOuterPunctuation(normalized)
  if (STANDALONE_GLOBAL_TOKENS.has(stripped)) {
    return {
      detected: true,
      confidence: 'high',
      scope: 'global',
      reason: 'standalone_global_opt_out',
    }
  }

  // 3. Channel-specific opt-out (checked before global patterns)
  const matchesEmail = EMAIL_OPT_OUT_PATTERNS.some((rx) => rx.test(normalized))
  const matchesWhatsApp = WHATSAPP_OPT_OUT_PATTERNS.some((rx) => rx.test(normalized))
  if (matchesEmail && matchesWhatsApp) {
    return {
      detected: true,
      confidence: 'high',
      scope: 'global',
      reason: 'multi_channel_opt_out',
    }
  }
  if (matchesEmail) {
    return {
      detected: true,
      confidence: 'high',
      scope: 'email',
      reason: 'channel_specific_email_opt_out',
    }
  }
  if (matchesWhatsApp) {
    return {
      detected: true,
      confidence: 'high',
      scope: 'whatsapp',
      reason: 'channel_specific_whatsapp_opt_out',
    }
  }

  // 4. Global high-confidence opt-out patterns
  for (const entry of GLOBAL_OPT_OUT_PATTERNS) {
    if (entry.rx.test(normalized)) {
      return {
        detected: true,
        confidence: 'high',
        scope: 'global',
        reason: entry.reason,
      }
    }
  }

  // 5. Ambiguous / low-confidence intent (do not auto-apply global opt-out)
  for (const entry of AMBIGUOUS_PATTERNS) {
    if (entry.rx.test(normalized)) {
      return {
        detected: true,
        confidence: 'ambiguous',
        scope: 'none',
        reason: entry.reason,
      }
    }
  }

  return NO_OPT_OUT
}
