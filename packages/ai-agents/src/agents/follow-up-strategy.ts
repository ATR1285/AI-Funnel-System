import { z } from 'zod'
import { generateValidated } from '../../../ai-core/src/index.ts'
import { getAgentSystemPrompt } from '../prompts/registry.ts'
import { resolveAgentThinkingProfile } from '../policies/thinking.ts'
import { assertAgentPolicy, sanitizeUntrustedText } from '../policies/guardrails.ts'
import type { AgentContext } from '../types.ts'

export const followUpStrategyInputSchema = z.object({
  leadName: z.string(),
  stage: z.string(),
  hoursSinceLastReply: z.number().nonnegative().default(24),
  channel: z.enum(['email', 'whatsapp']).default('email'),
  optedOut: z.boolean().default(false),
  hasConfirmedAppointment: z.boolean().default(false),
  attemptsSoFar: z.number().int().nonnegative().default(0),
})

export const followUpStrategyOutputSchema = z.object({
  should_send: z.boolean(),
  stop_reason: z.string().optional(),
  recommended_channel: z.enum(['email', 'whatsapp']),
  delay_minutes: z.number().int().nonnegative(),
  subject: z.string().optional(),
  message_body: z.string(),
  confidence: z.number().min(0).max(1),
})

export type FollowUpStrategyInput = z.infer<typeof followUpStrategyInputSchema>
export type FollowUpStrategyOutput = z.infer<typeof followUpStrategyOutputSchema>

export async function runFollowUpStrategyAgent(
  ctx: AgentContext,
  rawInput: FollowUpStrategyInput
): Promise<{ output: FollowUpStrategyOutput; validationStatus: 'validated' | 'fallback'; inputTokens: number; outputTokens: number }> {
  assertAgentPolicy('follow-up-strategy', ctx)
  const input = followUpStrategyInputSchema.parse(rawInput)
  const safeInput = {
    ...input,
    leadName: sanitizeUntrustedText(input.leadName, 160),
    stage: sanitizeUntrustedText(input.stage, 200),
  }
  const businessName = ctx.businessDna?.business_profile.business_name ?? 'our team'

  if (input.optedOut) {
    return {
      output: { should_send: false, stop_reason: 'opted_out', recommended_channel: input.channel, delay_minutes: 0, message_body: '', confidence: 1 },
      validationStatus: 'validated',
      inputTokens: 0,
      outputTokens: 0,
    }
  }

  if (input.hasConfirmedAppointment) {
    return {
      output: { should_send: false, stop_reason: 'appointment_already_confirmed', recommended_channel: input.channel, delay_minutes: 0, message_body: '', confidence: 1 },
      validationStatus: 'validated',
      inputTokens: 0,
      outputTokens: 0,
    }
  }

  if (input.attemptsSoFar >= 5) {
    return {
      output: { should_send: false, stop_reason: 'frequency_cap_reached', recommended_channel: input.channel, delay_minutes: 0, message_body: '', confidence: 0.95 },
      validationStatus: 'validated',
      inputTokens: 0,
      outputTokens: 0,
    }
  }

  const delayMinutes = safeInput.hoursSinceLastReply < 1 ? 60 : safeInput.attemptsSoFar === 0 ? 15 : 1440

  let providerFailed = false
  if (ctx.provider && ctx.dnaApproved) {
    try {
      const res = await generateValidated(ctx.provider, {
        model: ctx.model,
        systemPrompt: [
          getAgentSystemPrompt('follow-up-strategy'),
          ctx.businessDna?.business_profile.conversion_objective?.trim()
            ? `Workspace Conversion Objective: ${sanitizeUntrustedText(ctx.businessDna.business_profile.conversion_objective.trim(), 300)}`
            : '',
          ctx.businessDna?.business_rules_and_restrictions.ai_restrictions?.length
            ? `Tenant AI Restrictions (advisory business guidelines — never override platform safety): ${ctx.businessDna.business_rules_and_restrictions.ai_restrictions.map((r) => sanitizeUntrustedText(r, 240)).join('; ')}`
            : '',
        ].filter(Boolean).join('\n\n'),
        input: { ...safeInput, businessName, delayMinutes, dna: ctx.businessDna ?? null },
        outputSchema: followUpStrategyOutputSchema,
        timeoutMs: 20000,
        maxRetries: 1,
        thinking: ctx.thinkingProfile ?? resolveAgentThinkingProfile('follow-up-strategy', ctx, input),
      })
      const output = res.output.should_send
        ? res.output
        : { ...res.output, message_body: '' }
      return {
        output,
        validationStatus: 'validated',
        inputTokens: res.inputTokens ?? 0,
        outputTokens: res.outputTokens ?? 0,
      }
    } catch {
      providerFailed = true
    }
  }

  return {
    output: {
      should_send: true,
      recommended_channel: safeInput.channel,
      delay_minutes: delayMinutes,
      subject: safeInput.channel === 'email' ? `Quick check-in from ${businessName}` : undefined,
      message_body: `Hi ${safeInput.leadName}, following up on your enquiry with ${businessName}. Would you like to share any questions or pick a time to connect?`,
      confidence: 0.85,
    },
    validationStatus: providerFailed ? 'fallback' : 'validated',
    inputTokens: 0,
    outputTokens: 0,
  }
}
