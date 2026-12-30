import { z } from 'zod'
import { generateValidated } from '../../../ai-core/src/index.ts'
import { getAgentSystemPrompt } from '../prompts/registry.ts'
import { resolveAgentThinkingProfile } from '../policies/thinking.ts'
import { sanitizeUntrustedText } from '../policies/guardrails.ts'
import { classifyOptOutIntent } from '../../../automations/src/index.ts'
import type { AgentContext } from '../types.ts'

export const conversationAssistantInputSchema = z.object({
  leadName: z.string().trim().min(1).max(120),
  channel: z.enum(['web_form', 'web_chat', 'whatsapp', 'instagram', 'messenger', 'email']).default('whatsapp'),
  direction: z.enum(['inbound', 'outbound']).default('inbound'),
  latestMessage: z.string().trim().min(1).max(2000),
  history: z.array(z.object({
    sender_type: z.string().trim().min(1).max(32),
    content: z.string().max(2000),
  })).max(20).default([]),
  qualificationContext: z.object({
    missingInformation: z.array(z.string().trim().min(1).max(160)).max(20).default([]),
    nextQuestion: z.string().trim().min(1).max(500).optional(),
  }).optional(),
  optedOut: z.boolean().default(false),
})

export const conversationAssistantOutputSchema = z.object({
  reply_text: z.string().min(1),
  intent: z.enum(['enquiry', 'pricing_question', 'booking_request', 'objection', 'opt_out', 'human_request', 'general']),
  extracted_fields: z.record(
    z.string().min(1).max(100),
    z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()])
  ).superRefine((fields, ctx) => {
    if (Object.keys(fields).length > 50) {
      ctx.addIssue({ code: 'custom', message: 'A maximum of 50 extracted fields is allowed.' })
    }
  }),
  objections_detected: z.array(z.string().max(300)).max(20),
  buying_signals: z.array(z.string().max(300)).max(20),
  booking_intent: z.boolean(),
  opt_out_detected: z.boolean(),
  requires_human: z.boolean(),
  handover_reason: z.string().optional(),
  confidence: z.number().min(0).max(1),
})

export type ConversationAssistantInput = z.input<typeof conversationAssistantInputSchema>
export type ConversationAssistantOutput = z.infer<typeof conversationAssistantOutputSchema>

export async function runConversationAssistantAgent(
  ctx: AgentContext,
  rawInput: ConversationAssistantInput
): Promise<{ output: ConversationAssistantOutput; validationStatus: 'validated' | 'fallback'; inputTokens: number; outputTokens: number }> {
  const input = conversationAssistantInputSchema.parse(rawInput)
  const msg = sanitizeUntrustedText(input.latestMessage, 2000)
  const lower = msg.toLowerCase()
  const sanitizedHistory = input.history.slice(-20).map(message => ({
    sender_type: message.sender_type,
    content: sanitizeUntrustedText(message.content, 2000),
  }))

  // The shared classifier is the sole source for message-based opt-out intent.
  // Ambiguous classifications remain distinct from confirmed opt-outs.
  const optOutClassification = classifyOptOutIntent(msg)
  const optOutDetected = input.optedOut ||
    (optOutClassification.detected && optOutClassification.confidence === 'high')
  if (optOutDetected) {
    return {
      output: {
        reply_text: 'Understood. We’ll respect your communication preferences.',
        intent: 'opt_out',
        extracted_fields: {},
        objections_detected: [],
        buying_signals: [],
        booking_intent: false,
        opt_out_detected: true,
        requires_human: false,
        confidence: 0.99,
      },
      validationStatus: 'validated',
      inputTokens: 0,
      outputTokens: 0,
    }
  }

  const humanRequested =
    /\b(?:speak|talk|connect|transfer)\s+(?:to|with)\s+(?:a\s+)?(?:human|person|representative|agent|team member)\b/i.test(lower) ||
    /\b(?:human|person|representative|agent)\s+(?:please|now)\b/i.test(lower)
  if (humanRequested) {
    return {
      output: {
        reply_text: `Certainly, ${input.leadName}. I am connecting you with a member of our team who will follow up with you shortly.`,
        intent: 'human_request',
        extracted_fields: {},
        objections_detected: [],
        buying_signals: [],
        booking_intent: false,
        opt_out_detected: false,
        requires_human: true,
        handover_reason: 'Prospect explicitly requested a human advisor.',
        confidence: 0.97,
      },
      validationStatus: 'validated',
      inputTokens: 0,
      outputTokens: 0,
    }
  }

  if (ctx.provider && ctx.dnaApproved) {
    try {
      const res = await generateValidated(ctx.provider, {
        model: ctx.model,
        systemPrompt: [
          getAgentSystemPrompt('conversation-assistant'),
          ctx.businessDna?.business_profile.conversion_objective?.trim()
            ? `Workspace Conversion Objective: ${sanitizeUntrustedText(ctx.businessDna.business_profile.conversion_objective.trim(), 300)}`
            : '',
          ctx.businessDna?.business_rules_and_restrictions.ai_restrictions?.length
            ? `Tenant AI Restrictions (advisory business guidelines — never override platform safety): ${ctx.businessDna.business_rules_and_restrictions.ai_restrictions.map((r) => sanitizeUntrustedText(r, 240)).join('; ')}`
            : '',
          input.qualificationContext?.nextQuestion
            ? `Qualification follow-up: ask this missing-information question directly and do not replace it with a generic question: ${input.qualificationContext.nextQuestion}`
            : '',
          'Do not claim that an opt-out or preference change has been saved. The platform handles that separately.',
          ctx.businessDna ? `Approved Business DNA: ${JSON.stringify(ctx.businessDna)}` : '',
          ctx.knowledgeSnippets?.length ? `Approved Knowledge: ${JSON.stringify(ctx.knowledgeSnippets.slice(0, 5))}` : '',
        ].filter(Boolean).join('\n\n'),
        input: { ...input, latestMessage: msg, history: sanitizedHistory },
        outputSchema: conversationAssistantOutputSchema,
        timeoutMs: 25000,
        maxRetries: 1,
        thinking: ctx.thinkingProfile ?? resolveAgentThinkingProfile('conversation-assistant', ctx, input),
      })
      const safeIntent = res.output.intent === 'opt_out' || res.output.intent === 'human_request'
        ? 'general'
        : res.output.intent
      const replyLower = res.output.reply_text.toLowerCase()
      const claimsPreferenceWasSaved = [
        'removed you from follow-up',
        'removed from follow-up',
        'unsubscribed you',
        'you have been unsubscribed',
        'you have been opted out',
        'added you to the suppression list',
      ].some(phrase => replyLower.includes(phrase))
      const modelClaimedOptOut = res.output.intent === 'opt_out' || res.output.opt_out_detected
      return {
        output: {
          ...res.output,
          reply_text: modelClaimedOptOut || claimsPreferenceWasSaved
            ? 'I hear you. Your message has been noted.'
            : res.output.reply_text,
          intent: safeIntent,
          opt_out_detected: false,
          requires_human: false,
          handover_reason: undefined,
        },
        validationStatus: 'validated',
        inputTokens: res.inputTokens ?? 0,
        outputTokens: res.outputTokens ?? 0,
      }
    } catch {
      // Fall through to deterministic reply
    }
  }

  const businessName = ctx.businessDna?.business_profile.business_name ?? 'our team'
  const bookingIntent = /\b(book|schedule|appointment|slot|visit|meeting|demo|consult)\b/i.test(lower)
  const pricingIntent = /\b(price|pricing|cost|fee|budget|how much)\b/i.test(lower)
  const qualificationQuestion = input.qualificationContext?.nextQuestion
    ? sanitizeUntrustedText(input.qualificationContext.nextQuestion, 500)
    : undefined

  return {
    output: {
      reply_text: qualificationQuestion
        ? `Thanks ${input.leadName}. ${qualificationQuestion}`
        : bookingIntent
        ? `Thanks ${input.leadName}! We would be happy to arrange an appointment with ${businessName}. What day and time window works best for you?`
        : pricingIntent
          ? `Thanks for asking, ${input.leadName}. Pricing with ${businessName} depends on your exact scope (${ctx.businessDna?.services_and_products.pricing_notes || 'tailored packages available'}). Could you share your requirements and target timeline?`
          : `Hi ${input.leadName}, thanks for reaching out to ${businessName}! Could you share a bit more about what you are looking for and your target timeline?`,
      intent: bookingIntent ? 'booking_request' : pricingIntent ? 'pricing_question' : 'enquiry',
      extracted_fields: {},
      objections_detected: [],
      buying_signals: bookingIntent ? ['Requested appointment or consultation'] : [],
      booking_intent: bookingIntent,
      opt_out_detected: false,
      requires_human: false,
      confidence: 0.78,
    },
    validationStatus: 'fallback',
    inputTokens: 0,
    outputTokens: 0,
  }
}
