import { z } from 'zod'
import {
  evaluateLeadWithBusinessDna,
  scoreBreakdownSchema,
  type ApprovedDnaResolution,
  type DnaLeadEvaluationResult,
} from '../../../ai-core/src/dna-qualification.ts'
import { assertAgentPolicy, sanitizeUntrustedText } from '../policies/guardrails.ts'
import type { AgentContext } from '../types.ts'

const qualificationAnswerValueSchema = z.union([
  z.string().max(2000),
  z.number().finite(),
  z.boolean(),
  z.null(),
])

const qualificationAnswersSchema = z.record(
  z.string().min(1).max(100),
  qualificationAnswerValueSchema,
).superRefine((answers, ctx) => {
  if (Object.keys(answers).length > 50) {
    ctx.addIssue({
      code: 'custom',
      message: 'A maximum of 50 qualification answers is allowed.',
    })
  }
})

export const leadQualificationInputSchema = z.object({
  leadId: z.string().trim().min(1).max(128).optional(),
  leadName: z.string().trim().min(1).max(160),
  email: z.string().trim().max(320).optional(),
  phone: z.string().trim().max(40).optional(),
  serviceInquiry: z.string().max(4000).default(''),
  budgetText: z.string().max(200).optional(),
  budgetNumeric: z.number().finite().min(0).max(1_000_000_000_000).optional(),
  location: z.string().max(200).optional(),
  timelineText: z.string().max(200).optional(),
  timelineDays: z.number().finite().min(0).max(36_500).optional(),
  financingStatus: z.string().max(100).optional(),
  answers: qualificationAnswersSchema.default({}),
  rules: z.object({
    minimum_budget: z.number().optional(),
    required_fields: z.array(z.string()).default([]),
    disqualifiers: z.array(z.string()).default([]),
    minimum_confidence: z.number().min(0).max(1).default(0.65),
  }).default({ required_fields: [], disqualifiers: [], minimum_confidence: 0.65 }),
})

export const leadQualificationOutputSchema = z.object({
  classification: z.enum(['qualified', 'unqualified', 'review']),
  qualification_status: z.enum(['qualified', 'disqualified', 'needs_more_info', 'needs_human_review']),
  score: z.number().int().min(0).max(100),
  score_breakdown: scoreBreakdownSchema,
  dna_version: z.number().int().positive().nullable(),
  reasoning_summary: z.string(),
  confidence: z.number().min(0).max(1),
  extracted_fields: z.record(z.string(), z.unknown()),
  missing_information: z.array(z.string()),
  evidence: z.array(z.string()),
  next_question: z.string().optional(),
  requires_human: z.boolean(),
})

// Keep the public caller type broad for persisted/legacy pipeline payloads;
// the runtime schema below is the authority and rejects non-scalar answers.
export type LeadQualificationInput = Omit<z.input<typeof leadQualificationInputSchema>, 'answers'> & {
  answers?: Record<string, unknown>
}
export type LeadQualificationOutput = z.infer<typeof leadQualificationOutputSchema>

export async function runLeadQualificationAgent(
  ctx: AgentContext,
  rawInput: LeadQualificationInput
): Promise<{
  output: LeadQualificationOutput
  evaluation: DnaLeadEvaluationResult
  validationStatus: 'validated' | 'fallback'
  inputTokens: number
  outputTokens: number
}> {
  assertAgentPolicy('lead-qualification', ctx)
  const input = leadQualificationInputSchema.parse(rawInput)
  const inquiry = sanitizeUntrustedText(input.serviceInquiry, 2000)
  const safeAnswers = Object.fromEntries(
    Object.entries(input.answers).map(([key, value]) => [
      sanitizeUntrustedText(key, 100),
      typeof value === 'string' ? sanitizeUntrustedText(value, 2000) : value,
    ])
  )

  const dnaResolution: ApprovedDnaResolution = {
    ok: true,
    workspaceId: ctx.workspaceId,
    version: ctx.dnaVersion!,
    dna: ctx.businessDna!,
  }

  const evaluation = await evaluateLeadWithBusinessDna({
    dnaResolution,
    lead: {
      leadId: input.leadId || 'pipeline-lead',
      name: sanitizeUntrustedText(input.leadName, 160),
      email: input.email ? sanitizeUntrustedText(input.email, 320) : undefined,
      phone: input.phone ? sanitizeUntrustedText(input.phone, 40) : undefined,
      serviceInquiry: inquiry,
      budgetText: input.budgetText ? sanitizeUntrustedText(input.budgetText, 200) : undefined,
      budgetNumeric: input.budgetNumeric,
      location: input.location ? sanitizeUntrustedText(input.location, 200) : undefined,
      timelineText: input.timelineText ? sanitizeUntrustedText(input.timelineText, 200) : undefined,
      timelineDays: input.timelineDays,
      financingStatus: input.financingStatus ? sanitizeUntrustedText(input.financingStatus, 100) : undefined,
      answers: safeAnswers,
    },
    knowledgeSnippets: ctx.knowledgeSnippets,
    provider: ctx.provider,
    model: ctx.model,
  })

  const missing = evaluation.missing_information
  const nextQuestion = missing.length
    ? `Could you share your ${missing[0]} so we can match you with the right option?`
    : undefined

  const output: LeadQualificationOutput = {
    classification: evaluation.db_classification,
    qualification_status: evaluation.qualification_status,
    score: evaluation.score,
    score_breakdown: evaluation.score_breakdown,
    dna_version: evaluation.dna_version,
    reasoning_summary: evaluation.reasoning_summary,
    confidence: evaluation.confidence,
    extracted_fields: {
      ...safeAnswers,
      ...(input.budgetNumeric !== undefined ? { budgetNumeric: input.budgetNumeric } : {}),
      ...(input.timelineDays !== undefined ? { timelineDays: input.timelineDays } : {}),
    },
    missing_information: missing,
    evidence: evaluation.reasons,
    next_question: nextQuestion,
    requires_human: evaluation.qualification_status === 'needs_human_review',
  }

  return {
    output,
    evaluation,
    // A deterministic result is still validated. Only report fallback when an
    // available AI provider was attempted but the evaluator fell back to rules.
    validationStatus: ctx.provider &&
      (evaluation.provider === 'dna-rule-engine' || evaluation.provider === 'dna-guardrail')
      ? 'fallback'
      : 'validated',
    inputTokens: evaluation.inputTokens ?? 0,
    outputTokens: evaluation.outputTokens ?? 0,
  }
}
