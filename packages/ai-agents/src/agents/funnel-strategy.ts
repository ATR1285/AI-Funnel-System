import { z } from 'zod'
import { generateValidated } from '../../../ai-core/src/index.ts'
import { getAgentSystemPrompt } from '../prompts/registry.ts'
import { resolveAgentThinkingProfile } from '../policies/thinking.ts'
import { assertAgentPolicy, sanitizeUntrustedText } from '../policies/guardrails.ts'
import type { AgentContext } from '../types.ts'

export const funnelStrategyInputSchema = z.object({
  objective: z.string().trim().min(2).max(1000),
  direction: z.enum(['inbound', 'outbound']),
  channel: z.enum(['web_form', 'web_chat', 'whatsapp', 'instagram', 'messenger', 'meta_lead_ads', 'email', 'multi']).default('whatsapp'),
  industry: z.string().trim().max(160).default('General Business'),
})

export const funnelStrategyOutputSchema = z.object({
  suggested_name: z.string().min(1).max(160),
  headline: z.string().min(1).max(240),
  description: z.string().min(1).max(2000),
  qualification_questions: z.array(z.string().min(1).max(300)).min(1).max(12),
  follow_up_strategy: z.string().min(1).max(2000),
  handover_trigger: z.string().min(1).max(1000),
  requires_client_approval: z.boolean(),
  confidence: z.number().min(0).max(1),
})

export type FunnelStrategyInput = z.infer<typeof funnelStrategyInputSchema>
export type FunnelStrategyOutput = z.infer<typeof funnelStrategyOutputSchema>

export async function runFunnelStrategyAgent(
  ctx: AgentContext,
  rawInput: FunnelStrategyInput
): Promise<{ output: FunnelStrategyOutput; validationStatus: 'validated' | 'fallback'; inputTokens: number; outputTokens: number }> {
  assertAgentPolicy('funnel-strategy', ctx)
  const input = funnelStrategyInputSchema.parse(rawInput)
  const safeInput = {
    ...input,
    objective: sanitizeUntrustedText(input.objective, 2000),
    industry: sanitizeUntrustedText(input.industry, 200),
  }
  const businessName = ctx.businessDna?.business_profile.business_name ?? 'Your Business'

  if (ctx.provider && ctx.dnaApproved) {
    try {
      const res = await generateValidated(ctx.provider, {
        model: ctx.model,
        systemPrompt: [
          getAgentSystemPrompt('funnel-strategy'),
          ctx.businessDna?.business_profile.conversion_objective?.trim()
            ? `Workspace Conversion Objective: ${sanitizeUntrustedText(ctx.businessDna.business_profile.conversion_objective.trim(), 300)}`
            : '',
        ].filter(Boolean).join('\n\n'),
        input: { ...safeInput, businessName, dna: ctx.businessDna ?? null },
        outputSchema: funnelStrategyOutputSchema,
        timeoutMs: 25000,
        maxRetries: 1,
        thinking: ctx.thinkingProfile ?? resolveAgentThinkingProfile('funnel-strategy', ctx, safeInput),
      })
      return {
        output: { ...res.output, requires_client_approval: input.direction === 'outbound' ? true : res.output.requires_client_approval },
        validationStatus: 'validated',
        inputTokens: res.inputTokens ?? 0,
        outputTokens: res.outputTokens ?? 0,
      }
    } catch {
      // Deterministic fallback
    }
  }

  return {
    output: {
      suggested_name: `${businessName} — ${input.direction === 'outbound' ? 'Reactivation' : 'Enquiry'} (${input.channel})`,
      headline: input.direction === 'outbound'
        ? `Reconnect with ${businessName}`
        : `Get Qualified & Book with ${businessName}`,
      description: `AI-guided ${safeInput.direction} funnel for ${safeInput.objective}.`,
      qualification_questions: [
        'Which service or package are you most interested in?',
        'What is your preferred timeline?',
        'What budget range works best for you?',
      ],
      follow_up_strategy: input.direction === 'outbound'
        ? 'Single personalized outreach + 48h gentle check-in; stop immediately on reply or opt-out.'
        : 'Instant welcome reply (<60s), 24h nudge if unanswered, 72h value check-in.',
      handover_trigger: 'Escalate to human advisor when confidence < 0.65 or prospect requests a human.',
      requires_client_approval: input.direction === 'outbound',
      confidence: ctx.dnaApproved ? 0.88 : 0.7,
    },
    validationStatus: 'fallback',
    inputTokens: 0,
    outputTokens: 0,
  }
}
