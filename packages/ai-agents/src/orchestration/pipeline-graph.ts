import { Annotation, END, START, StateGraph } from '@langchain/langgraph/web'
import { assertAgentPolicy } from '../policies/guardrails.ts'
import { resolveAgentThinkingProfile } from '../policies/thinking.ts'
import { runBusinessAnalysisAgent as rawrunBusinessAnalysisAgent, type BusinessAnalysisInput, type BusinessAnalysisOutput } from '../agents/business-analysis.ts'
import { runFunnelStrategyAgent as rawrunFunnelStrategyAgent, type FunnelStrategyInput, type FunnelStrategyOutput } from '../agents/funnel-strategy.ts'
import { runLeadQualificationAgent as rawrunLeadQualificationAgent, type LeadQualificationInput, type LeadQualificationOutput } from '../agents/lead-qualification.ts'
import { runLeadScoringAgent as rawrunLeadScoringAgent, type LeadScoringOutput } from '../agents/lead-scoring.ts'
import { runConversationAssistantAgent as rawrunConversationAssistantAgent, type ConversationAssistantOutput } from '../agents/conversation-assistant.ts'
import { runBookingAssistantAgent as rawrunBookingAssistantAgent, type BookingAssistantOutput } from '../agents/booking-assistant.ts'
import { runFollowUpStrategyAgent as rawrunFollowUpStrategyAgent, type FollowUpStrategyOutput } from '../agents/follow-up-strategy.ts'
import { runNoShowRecoveryAgent as rawrunNoShowRecoveryAgent, type NoShowRecoveryInput, type NoShowRecoveryOutput } from '../agents/no-show-recovery.ts'
import type { DnaLeadEvaluationResult, QualificationStatus, ScoreBreakdown } from '../../../ai-core/src/dna-qualification.ts'
import {
  canProceedToBooking,
  canProceedToFollowUp,
  shouldHandoverToHuman,
  type BookingPolicyReasonCode,
  type FollowUpPolicyReasonCode,
  type HumanHandoverReasonCode,
  type PolicyDecision,
} from '../../../automations/src/index.ts'
import type { AgentContext, AgentName, AgentTraceStep } from '../types.ts'

import { observed } from './observe.ts'
const runBusinessAnalysisAgent = observed('business-analysis', rawrunBusinessAnalysisAgent)
const runFunnelStrategyAgent = observed('funnel-strategy', rawrunFunnelStrategyAgent)
const runLeadQualificationAgent = observed('lead-qualification', rawrunLeadQualificationAgent)
const runLeadScoringAgent = observed('lead-scoring', rawrunLeadScoringAgent)
const runConversationAssistantAgent = observed('conversation-assistant', rawrunConversationAssistantAgent)
const runBookingAssistantAgent = observed('booking-assistant', rawrunBookingAssistantAgent)
const runFollowUpStrategyAgent = observed('follow-up-strategy', rawrunFollowUpStrategyAgent)
const runNoShowRecoveryAgent = observed('no-show-recovery', rawrunNoShowRecoveryAgent)

export type PlatformBookingValidationStatus =
  | 'available'
  | 'slot_conflict'
  | 'duplicate_request'
  | 'manual_mode'
  | 'calendar_api_failure'
  | 'database_failure'
  | 'timeout'
  | 'invalid_config'

export interface LeadPipelineInput {
  leadId?: string
  conversationId?: string
  leadName: string
  email?: string
  phone?: string
  serviceInquiry: string
  budgetText?: string
  budgetNumeric?: number
  minimumBudget?: number
  location?: string
  timelineText?: string
  timelineDays?: number
  financingStatus?: string
  answers?: Record<string, unknown>
  latestMessage?: string
  conversationHistory?: Array<{ sender_type: string; content: string }>
  channel?: 'web_form' | 'web_chat' | 'whatsapp' | 'instagram' | 'messenger' | 'email'
  bookingMode?: 'connected_calendar' | 'manual'
  bookingConfigValid?: boolean
  bookingValidationStatus?: PlatformBookingValidationStatus
  availableSlots?: string[]
  requestedSlot?: string
  timezone?: string
  optedOut?: boolean
  suppressed?: boolean
  channelConsent?: boolean
  hasConfirmedAppointment?: boolean
  leadLifecycleStage?: string
  autoBookThreshold?: number
  messagesExchanged?: number
  sourceQualityScore?: number
  messagesSentLast24h?: number
  maxMessagesPer24h?: number
  currentHourUtc?: number
  quietHoursStartUtc?: number
  quietHoursEndUtc?: number
  ignoreQuietHours?: boolean
  workspaceAutomationEnabled?: boolean
  attemptsSoFar?: number
  hoursSinceLastActivity?: number
  rules?: LeadQualificationInput['rules']
}

export interface LeadPipelineResult {
  orchestrationEngine: 'langgraph'
  validationStatus: 'validated' | 'fallback'
  leadId?: string
  conversationId?: string
  qualification?: LeadQualificationOutput
  scoring?: LeadScoringOutput
  qualificationStatus?: QualificationStatus
  qualificationScore?: number
  scoreBreakdown?: ScoreBreakdown
  qualificationReasons?: string[]
  missingInformation?: string[]
  dnaVersion?: number | null
  evaluationId?: string
  dnaEvaluation?: DnaLeadEvaluationResult
  conversation?: ConversationAssistantOutput
  booking?: BookingAssistantOutput
  followUp?: FollowUpStrategyOutput
  bookingEligibility?: PolicyDecision<BookingPolicyReasonCode>
  bookingValidationStatus?: PlatformBookingValidationStatus
  followUpEligibility?: PolicyDecision<FollowUpPolicyReasonCode>
  handoverDecision?: PolicyDecision<HumanHandoverReasonCode>
  nextStep: 'booking' | 'follow_up' | 'human_handover' | 'opt_out_stop' | 'disqualified_stop' | 'follow_up_blocked'
  trace: AgentTraceStep[]
  totalInputTokens: number
  totalOutputTokens: number
}

function withCalibratedThinking(agentName: AgentName, ctx: AgentContext, input: Record<string, unknown>, depthOffset: number): AgentContext {
  return {
    ...ctx,
    callDepth: (ctx.callDepth ?? 0) + depthOffset,
    thinkingProfile: resolveAgentThinkingProfile(agentName, ctx, input),
  }
}

const LeadPipelineAnnotation = Annotation.Root({
  ctx: Annotation<AgentContext>,
  input: Annotation<LeadPipelineInput>,
  qualification: Annotation<LeadQualificationOutput | undefined>,
  scoring: Annotation<LeadScoringOutput | undefined>,
  qualificationStatus: Annotation<QualificationStatus | undefined>,
  qualificationScore: Annotation<number | undefined>,
  scoreBreakdown: Annotation<ScoreBreakdown | undefined>,
  qualificationReasons: Annotation<string[] | undefined>,
  missingInformation: Annotation<string[] | undefined>,
  dnaVersion: Annotation<number | null | undefined>,
  dnaEvaluation: Annotation<DnaLeadEvaluationResult | undefined>,
  conversation: Annotation<ConversationAssistantOutput | undefined>,
  booking: Annotation<BookingAssistantOutput | undefined>,
  followUp: Annotation<FollowUpStrategyOutput | undefined>,
  bookingEligibility: Annotation<PolicyDecision<BookingPolicyReasonCode> | undefined>,
  bookingValidationStatus: Annotation<PlatformBookingValidationStatus | undefined>,
  followUpEligibility: Annotation<PolicyDecision<FollowUpPolicyReasonCode> | undefined>,
  handoverDecision: Annotation<PolicyDecision<HumanHandoverReasonCode> | undefined>,
  conversationVisited: Annotation<boolean>,
  bookingGateChecked: Annotation<boolean>,
  nextStep: Annotation<LeadPipelineResult['nextStep']>,
  totalInputTokens: Annotation<number>({
    reducer: (prev, next) => prev + next,
    default: () => 0,
  }),
  totalOutputTokens: Annotation<number>({
    reducer: (prev, next) => prev + next,
    default: () => 0,
  }),
  trace: Annotation<AgentTraceStep[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
  usedFallback: Annotation<boolean>({
    reducer: (prev, next) => prev || next,
    default: () => false,
  }),
})

type PipelineState = typeof LeadPipelineAnnotation.State

const VALID_QUAL_STATUSES = new Set<string>(['qualified', 'disqualified', 'needs_more_info', 'needs_human_review'])

function resolvePolicyChannel(channel?: LeadPipelineInput['channel']): 'email' | 'whatsapp' | 'instagram' | 'messenger' | 'internal' {
  if (channel === 'email' || channel === 'whatsapp' || channel === 'instagram' || channel === 'messenger') {
    return channel
  }
  return 'whatsapp'
}

function buildLeadPipelineGraph() {
  return new StateGraph(LeadPipelineAnnotation)
    .addNode('policy_guard', (state: PipelineState) => {
      assertAgentPolicy('lead-qualification', state.ctx)
      if (state.input.optedOut || state.input.suppressed) {
        const reason = state.input.optedOut ? 'opted-out' : 'suppressed'
        return {
          nextStep: 'opt_out_stop' as const,
          trace: [{
            node: 'policy_guard',
            status: 'completed' as const,
            detail: `Blocked ${reason} contact in workspace ${state.ctx.workspaceId}`,
          }],
        }
      }
      const handoverTriggers = state.ctx.businessDna?.business_rules_and_restrictions.handover_triggers ?? []
      const combinedText = `${state.input.latestMessage ?? ''} ${state.input.serviceInquiry ?? ''}`.toLowerCase()
      const matchedTrigger = combinedText.trim()
        ? handoverTriggers.find((t) => {
            const needle = t.trim().toLowerCase()
            return needle.length >= 3 && combinedText.includes(needle)
          })
        : undefined
      if (matchedTrigger) {
        const handover = shouldHandoverToHuman({ requiresHuman: true })
        return {
          nextStep: 'human_handover' as const,
          handoverDecision: {
            ...handover,
            allowed: true,
            reason: `Matched workspace handover trigger: ${matchedTrigger}`,
            metadata: { ...handover.metadata, trigger: matchedTrigger },
          },
          trace: [{
            node: 'policy_guard',
            status: 'completed' as const,
            detail: `Matched tenant handover trigger "${matchedTrigger}" in workspace ${state.ctx.workspaceId}`,
          }],
        }
      }
      return {
        trace: [{
          node: 'policy_guard',
          status: 'completed' as const,
          detail: `Pipeline policy verified for workspace ${state.ctx.workspaceId}`,
        }],
      }
    })
    .addNode('lead_qualification', async (state: PipelineState) => {
      const nodeStart = Date.now()
      const qualInput: LeadQualificationInput = {
        leadId: state.input.leadId,
        leadName: state.input.leadName,
        email: state.input.email,
        phone: state.input.phone,
        serviceInquiry: state.input.serviceInquiry,
        budgetText: state.input.budgetText,
        budgetNumeric: state.input.budgetNumeric,
        location: state.input.location,
        timelineText: state.input.timelineText,
        timelineDays: state.input.timelineDays,
        financingStatus: state.input.financingStatus,
        answers: state.input.answers ?? {},
        rules: state.input.rules ?? {
          minimum_budget: state.input.minimumBudget,
          required_fields: [],
          disqualifiers: [],
          minimum_confidence: 0.65,
        },
      }
      try {
        const res = await runLeadQualificationAgent(withCalibratedThinking('lead-qualification', state.ctx, qualInput, 0), qualInput)
        const qualStatus = res.evaluation.qualification_status
        const valid = VALID_QUAL_STATUSES.has(qualStatus)
        return {
          qualification: res.output,
          usedFallback: res.validationStatus === 'fallback',
          qualificationStatus: valid ? qualStatus : undefined,
          qualificationScore: res.evaluation.score,
          scoreBreakdown: res.evaluation.score_breakdown,
          qualificationReasons: res.evaluation.reasons,
          missingInformation: res.evaluation.missing_information,
          dnaVersion: res.evaluation.dna_version,
          dnaEvaluation: res.evaluation,
          nextStep: qualStatus === 'disqualified' ? ('disqualified_stop' as const) : state.nextStep,
          handoverDecision: shouldHandoverToHuman({
            qualificationStatus: qualStatus,
            qualificationValid: valid,
            requiresHuman: res.output.requires_human,
          }),
          totalInputTokens: res.inputTokens,
          totalOutputTokens: res.outputTokens,
          trace: [{
            node: 'lead-qualification',
            status: 'completed' as const,
            detail: `${res.output.qualification_status} (score=${res.evaluation.score}, dna_v=${res.evaluation.dna_version}, confidence=${res.output.confidence})`,
            durationMs: Math.max(1, Date.now() - nodeStart),
          }],
        }
      } catch {
        const handover = shouldHandoverToHuman({ qualificationValid: false, agentFailures: 1 })
        return {
          handoverDecision: handover,
          usedFallback: true,
          nextStep: 'human_handover' as const,
          trace: [{
            node: 'lead-qualification',
            status: 'skipped' as const,
            detail: 'Qualification execution failed; routed to human handover',
            durationMs: Math.max(1, Date.now() - nodeStart),
          }],
        }
      }
    })
    .addNode('lead_scoring', async (state: PipelineState) => {
      const nodeStart = Date.now()
      const scoreInput = {
        leadId: state.input.leadId,
        leadName: state.input.leadName,
        email: state.input.email,
        phone: state.input.phone,
        serviceInquiry: state.input.serviceInquiry,
        budgetText: state.input.budgetText,
        budgetNumeric: state.input.budgetNumeric,
        minimumBudget: state.input.minimumBudget ?? state.ctx.businessDna?.services_and_products.minimum_budget,
        location: state.input.location,
        timelineText: state.input.timelineText,
        timelineDays: state.input.timelineDays,
        financingStatus: state.input.financingStatus,
        answers: state.input.answers ?? {},
        messagesExchanged: state.input.messagesExchanged ?? 1,
        sourceQualityScore: state.input.sourceQualityScore ?? 7,
        hoursSinceLastActivity: state.input.hoursSinceLastActivity ?? 0,
        hasOptedIn: !state.input.optedOut,
        buyingSignals: [
          ...(state.qualification?.evidence ?? []),
          ...(state.conversation?.buying_signals ?? []),
        ],
        objections: state.conversation?.objections_detected ?? [],
      }
      const calibratedCtx = withCalibratedThinking('lead-scoring', state.ctx, scoreInput, 1)
      assertAgentPolicy('lead-scoring', calibratedCtx)
      const res = await runLeadScoringAgent(calibratedCtx, scoreInput, state.dnaEvaluation)
      return {
        scoring: res.output,
        usedFallback: res.validationStatus === 'fallback',
        totalInputTokens: res.inputTokens,
        totalOutputTokens: res.outputTokens,
        trace: [{
          node: 'lead-scoring',
          status: 'completed' as const,
          detail: `score=${res.output.score}/100 (${res.output.category})`,
          durationMs: Math.max(1, Date.now() - nodeStart),
        }],
      }
    })
    .addNode('booking_eligibility_gate', (state: PipelineState) => {
      const decision = canProceedToBooking({
        qualificationStatus: state.qualificationStatus ?? state.qualification?.qualification_status,
        score: state.scoring?.score ?? state.qualificationScore ?? 0,
        autoBookThreshold: state.input.autoBookThreshold ?? 75,
        requiresHuman: Boolean(state.qualification?.requires_human || state.conversation?.requires_human),
        optedOut: Boolean(state.input.optedOut || state.conversation?.opt_out_detected),
        suppressed: Boolean(state.input.suppressed),
        channelConsent: state.input.channelConsent,
        hasConfirmedAppointment: Boolean(state.input.hasConfirmedAppointment),
        workspaceId: state.ctx.workspaceId,
        dnaApproved: state.ctx.dnaApproved,
        bookingConfigValid: state.input.bookingConfigValid,
        leadLifecycleStage: state.input.leadLifecycleStage,
      })
      return {
        bookingEligibility: decision,
        bookingGateChecked: true,
        ...(decision.reasonCode === 'OPTED_OUT' || decision.reasonCode === 'SUPPRESSED'
          ? { nextStep: 'opt_out_stop' as const }
          : decision.reasonCode === 'HUMAN_REVIEW_REQUIRED'
            ? { nextStep: 'human_handover' as const }
            : {}),
        trace: [{
          node: 'booking_eligibility_gate',
          status: 'completed' as const,
          detail: `allowed=${decision.allowed} (${decision.reasonCode})`,
        }],
      }
    })
    .addNode('platform_booking_validation', (state: PipelineState) => {
      let validationStatus: PlatformBookingValidationStatus
      if (state.input.bookingValidationStatus) {
        validationStatus = state.input.bookingValidationStatus
      } else if ((state.input.bookingMode ?? 'manual') === 'manual') {
        validationStatus = 'manual_mode'
      } else if (state.input.bookingConfigValid === false) {
        validationStatus = 'invalid_config'
      } else if ((state.input.availableSlots ?? []).length > 0) {
        validationStatus = 'available'
      } else {
        validationStatus = 'manual_mode'
      }
      const handover = shouldHandoverToHuman({ bookingValidationStatus: validationStatus })
      return {
        bookingValidationStatus: validationStatus,
        ...(handover.allowed ? { handoverDecision: handover } : {}),
        trace: [{
          node: 'platform_booking_validation',
          status: 'completed' as const,
          detail: `status=${validationStatus}`,
        }],
      }
    })
    .addNode('conversation_assistant', async (state: PipelineState) => {
      const history = Array.isArray(state.input.conversationHistory) ? state.input.conversationHistory : []
      const convoInput = {
        leadName: state.input.leadName,
        channel: state.input.channel ?? 'whatsapp',
        direction: 'inbound' as const,
        latestMessage: state.input.latestMessage || state.input.serviceInquiry || 'Hello',
        history,
        qualificationContext: state.qualification
          ? {
              missingInformation: state.qualification.missing_information,
              nextQuestion: state.qualification.next_question,
            }
          : undefined,
        optedOut: Boolean(state.input.optedOut),
      }
      const calibratedCtx = withCalibratedThinking('conversation-assistant', state.ctx, convoInput, 2)
      assertAgentPolicy('conversation-assistant', calibratedCtx, { optedOut: state.input.optedOut })
      const res = await runConversationAssistantAgent(calibratedCtx, convoInput)
      const nextStep: LeadPipelineResult['nextStep'] = res.output.opt_out_detected
        ? 'opt_out_stop'
        : res.output.requires_human
          ? 'human_handover'
          : state.nextStep
      return {
        conversation: res.output,
        usedFallback: res.validationStatus === 'fallback',
        conversationVisited: true,
        nextStep,
        totalInputTokens: res.inputTokens,
        totalOutputTokens: res.outputTokens,
        trace: [{
          node: 'conversation-assistant',
          status: 'completed' as const,
          detail: `intent=${res.output.intent}, booking_intent=${res.output.booking_intent}, requires_human=${res.output.requires_human}, history_len=${history.length}`,
        }],
      }
    })
    .addNode('requalify_from_conversation', async (state: PipelineState) => {
      const answers = {
        ...(state.input.answers ?? {}),
        ...(state.conversation?.extracted_fields ?? {}),
      }
      const qualInput: LeadQualificationInput = {
        leadId: state.input.leadId,
        leadName: state.input.leadName,
        email: state.input.email,
        phone: state.input.phone,
        serviceInquiry: state.input.serviceInquiry,
        budgetText: state.input.budgetText,
        budgetNumeric: state.input.budgetNumeric,
        location: state.input.location,
        timelineText: state.input.timelineText,
        timelineDays: state.input.timelineDays,
        financingStatus: state.input.financingStatus,
        answers,
        rules: state.input.rules ?? {
          minimum_budget: state.input.minimumBudget,
          required_fields: [],
          disqualifiers: [],
          minimum_confidence: 0.65,
        },
      }
      const nodeStart = Date.now()
      try {
        const res = await runLeadQualificationAgent(
          withCalibratedThinking('lead-qualification', state.ctx, qualInput as unknown as Record<string, unknown>, 0),
          qualInput
        )
        return {
          input: { ...state.input, answers },
          qualification: res.output,
          qualificationStatus: res.evaluation.qualification_status,
          qualificationScore: res.evaluation.score,
          scoreBreakdown: res.evaluation.score_breakdown,
          qualificationReasons: res.evaluation.reasons,
          missingInformation: res.evaluation.missing_information,
          dnaVersion: res.evaluation.dna_version,
          dnaEvaluation: res.evaluation,
          usedFallback: res.validationStatus === 'fallback',
          handoverDecision: shouldHandoverToHuman({
            qualificationStatus: res.evaluation.qualification_status,
            qualificationValid: true,
            requiresHuman: res.output.requires_human,
          }),
          totalInputTokens: res.inputTokens,
          totalOutputTokens: res.outputTokens,
          trace: [{
            node: 'lead-qualification',
            status: 'completed' as const,
            detail: `Requalified from conversation fields (${res.output.qualification_status})`,
            durationMs: Math.max(1, Date.now() - nodeStart),
          }],
        }
      } catch {
        return {
          usedFallback: true,
          handoverDecision: shouldHandoverToHuman({ qualificationValid: false, agentFailures: 1 }),
          nextStep: 'human_handover' as const,
          trace: [{
            node: 'lead-qualification',
            status: 'skipped' as const,
            detail: 'Requalification from conversation fields failed; routed to human handover',
            durationMs: Math.max(1, Date.now() - nodeStart),
          }],
        }
      }
    })
    .addNode('booking_assistant', async (state: PipelineState) => {
      const effectiveMode =
        state.bookingValidationStatus === 'manual_mode' ? ('manual' as const) : (state.input.bookingMode ?? ('manual' as const))
      const bookingInput = {
        leadName: state.input.leadName,
        bookingMode: effectiveMode,
        availableSlots: state.input.availableSlots ?? [],
        requestedSlot: state.input.requestedSlot,
        timezone: state.input.timezone ?? 'UTC',
      }
      const calibratedCtx = withCalibratedThinking('booking-assistant', state.ctx, bookingInput, 3)
      assertAgentPolicy('booking-assistant', calibratedCtx, { optedOut: state.input.optedOut })
      const res = await runBookingAssistantAgent(calibratedCtx, bookingInput)
      return {
        booking: res.output,
        usedFallback: res.validationStatus === 'fallback',
        nextStep: 'booking' as const,
        totalInputTokens: res.inputTokens,
        totalOutputTokens: res.outputTokens,
        trace: [{
          node: 'booking-assistant',
          status: 'completed' as const,
          detail: `action=${res.output.action} (status=${res.output.booking_status_to_set ?? 'none'})`,
        }],
      }
    })
    .addNode('follow_up_eligibility_gate', (state: PipelineState) => {
      const decision = canProceedToFollowUp({
        channel: resolvePolicyChannel(state.input.channel),
        qualificationStatus: state.qualificationStatus ?? state.qualification?.qualification_status,
        leadLifecycleStage: state.input.leadLifecycleStage,
        requiresHuman: Boolean(state.qualification?.requires_human || state.conversation?.requires_human),
        optedOut: Boolean(state.input.optedOut || state.conversation?.opt_out_detected),
        suppressed: Boolean(state.input.suppressed),
        hasConsent: state.input.channelConsent,
        conversationStatus: state.conversation?.requires_human ? 'waiting_human' : 'open',
        hasConfirmedAppointment: Boolean(state.input.hasConfirmedAppointment),
        messagesSentLast24h: state.input.messagesSentLast24h,
        maxMessagesPer24h: state.input.maxMessagesPer24h,
        attemptsSoFar: state.input.attemptsSoFar ?? 0,
        currentHourUtc: state.input.currentHourUtc,
        quietHoursStartUtc: state.input.quietHoursStartUtc,
        quietHoursEndUtc: state.input.quietHoursEndUtc,
        ignoreQuietHours: state.input.ignoreQuietHours,
        workspaceAutomationEnabled: state.input.workspaceAutomationEnabled,
      })
      const nextStep: LeadPipelineResult['nextStep'] = decision.allowed
        ? state.nextStep
        : decision.reasonCode === 'OPTED_OUT' || decision.reasonCode === 'SUPPRESSED'
          ? 'opt_out_stop'
          : decision.reasonCode === 'HUMAN_REVIEW_REQUIRED' || decision.reasonCode === 'HUMAN_HANDOVER_ACTIVE'
            ? 'human_handover'
            : 'follow_up_blocked'
      return {
        followUpEligibility: decision,
        nextStep,
        trace: [{
          node: 'follow_up_eligibility_gate',
          status: 'completed' as const,
          detail: `allowed=${decision.allowed} (${decision.reasonCode})`,
        }],
      }
    })
    .addNode('follow_up_strategy', async (state: PipelineState) => {
      const channel = state.input.channel === 'email' ? ('email' as const) : ('whatsapp' as const)
      const followUpInput = {
        leadName: state.input.leadName,
        stage: state.qualification?.classification ?? 'review',
        hoursSinceLastReply: state.input.hoursSinceLastActivity ?? 1,
        channel,
        optedOut: Boolean(state.input.optedOut),
        hasConfirmedAppointment: Boolean(state.input.hasConfirmedAppointment),
        attemptsSoFar: state.input.attemptsSoFar ?? 0,
      }
      const calibratedCtx = withCalibratedThinking('follow-up-strategy', state.ctx, followUpInput, 3)
      assertAgentPolicy('follow-up-strategy', calibratedCtx, { optedOut: state.input.optedOut })
      const res = await runFollowUpStrategyAgent(calibratedCtx, followUpInput)
      return {
        followUp: res.output,
        usedFallback: res.validationStatus === 'fallback',
        nextStep: state.qualification?.requires_human
          ? ('human_handover' as const)
          : res.output.should_send
            ? ('follow_up' as const)
            : ('follow_up_blocked' as const),
        totalInputTokens: res.inputTokens,
        totalOutputTokens: res.outputTokens,
        trace: [{
          node: 'follow-up-strategy',
          status: 'completed' as const,
          detail: `should_send=${res.output.should_send} via ${res.output.recommended_channel}`,
        }],
      }
    })
    .addNode('human_handover', (state: PipelineState) => {
      const decision =
        state.handoverDecision?.allowed
          ? state.handoverDecision
          : shouldHandoverToHuman({
              qualificationStatus: state.qualificationStatus,
              qualificationValid: Boolean(state.qualification),
              requiresHuman: Boolean(
                state.qualification?.requires_human ||
                state.conversation?.requires_human ||
                (state.qualificationStatus === 'disqualified' && (state.qualification?.score_breakdown?.budget_fit ?? -1) === 0)
              ),
              bookingValidationStatus: state.bookingValidationStatus,
            })
      return {
        handoverDecision: decision,
        nextStep: 'human_handover' as const,
        trace: [{
          node: 'human_handover',
          status: 'completed' as const,
          detail: `Escalated (${decision.reasonCode})`,
        }],
      }
    })
    .addEdge(START, 'policy_guard')
    .addConditionalEdges(
      'policy_guard',
      (state: PipelineState) =>
        state.input.optedOut || state.input.suppressed
          ? END
          : state.nextStep === 'human_handover'
            ? 'human_handover'
            : 'lead_qualification',
      { lead_qualification: 'lead_qualification', human_handover: 'human_handover', [END]: END }
    )
    .addConditionalEdges(
      'lead_qualification',
      (state: PipelineState) => {
        const status = state.qualificationStatus
        if (!state.qualification || !status) return 'human_handover'
        if (status === 'disqualified') {
          const belowMinBudget = (state.qualification.score_breakdown?.budget_fit ?? -1) === 0
          return belowMinBudget ? 'lead_scoring' : END
        }
        if (status === 'needs_human_review') return 'human_handover'
        if (status === 'needs_more_info' || state.input.latestMessage) return 'conversation_assistant'
        return 'lead_scoring'
      },
      {
        lead_scoring: 'lead_scoring',
        conversation_assistant: 'conversation_assistant',
        human_handover: 'human_handover',
        [END]: END,
      }
    )
    .addConditionalEdges(
      'lead_scoring',
      (state: PipelineState) => {
        if (state.qualificationStatus === 'disqualified' && (state.qualification?.score_breakdown?.budget_fit ?? -1) === 0) {
          return 'human_handover'
        }
        if (state.conversation?.booking_intent && !state.bookingGateChecked) return 'booking_eligibility_gate'
        if (state.input.latestMessage && !state.conversationVisited) return 'conversation_assistant'
        if (state.conversationVisited) return 'follow_up_eligibility_gate'
        return 'booking_eligibility_gate'
      },
      {
        conversation_assistant: 'conversation_assistant',
        booking_eligibility_gate: 'booking_eligibility_gate',
        follow_up_eligibility_gate: 'follow_up_eligibility_gate',
        human_handover: 'human_handover',
      }
    )
    .addConditionalEdges(
      'booking_eligibility_gate',
      (state: PipelineState) => {
        const decision = state.bookingEligibility
        if (decision?.allowed) return 'platform_booking_validation'
        if (decision?.reasonCode === 'OPTED_OUT' || decision?.reasonCode === 'SUPPRESSED') return END
        if (decision?.reasonCode === 'HUMAN_REVIEW_REQUIRED') return 'human_handover'
        if (!state.conversationVisited && state.input.latestMessage) return 'conversation_assistant'
        return 'follow_up_eligibility_gate'
      },
      {
        platform_booking_validation: 'platform_booking_validation',
        conversation_assistant: 'conversation_assistant',
        follow_up_eligibility_gate: 'follow_up_eligibility_gate',
        human_handover: 'human_handover',
        [END]: END,
      }
    )
    .addConditionalEdges(
      'platform_booking_validation',
      (state: PipelineState) => {
        const v = state.bookingValidationStatus
        if (v === 'available' || v === 'manual_mode') return 'booking_assistant'
        if (v === 'slot_conflict' || v === 'duplicate_request') {
          return state.conversationVisited ? 'human_handover' : 'conversation_assistant'
        }
        return 'human_handover'
      },
      {
        booking_assistant: 'booking_assistant',
        conversation_assistant: 'conversation_assistant',
        human_handover: 'human_handover',
      }
    )
    .addConditionalEdges(
      'conversation_assistant',
      (state: PipelineState) => {
        if (state.conversation?.opt_out_detected) return END
        if (state.conversation?.requires_human) return 'human_handover'
        if (
          state.qualificationStatus === 'needs_more_info' &&
          Object.keys(state.conversation?.extracted_fields ?? {}).length > 0
        ) {
          return 'requalify_from_conversation'
        }
        if (state.qualificationStatus === 'qualified' && !state.scoring) return 'lead_scoring'
        if (state.conversation?.booking_intent && !state.bookingGateChecked) {
          return 'booking_eligibility_gate'
        }
        return 'follow_up_eligibility_gate'
      },
      {
        requalify_from_conversation: 'requalify_from_conversation',
        lead_scoring: 'lead_scoring',
        booking_eligibility_gate: 'booking_eligibility_gate',
        follow_up_eligibility_gate: 'follow_up_eligibility_gate',
        human_handover: 'human_handover',
        [END]: END,
      }
    )
    .addConditionalEdges(
      'requalify_from_conversation',
      (state: PipelineState) => {
        if (state.nextStep === 'human_handover') return 'human_handover'
        if (state.qualificationStatus === 'disqualified') return END
        if (state.qualificationStatus === 'needs_human_review') return 'human_handover'
        if (state.qualificationStatus === 'qualified') return 'lead_scoring'
        return 'follow_up_eligibility_gate'
      },
      {
        lead_scoring: 'lead_scoring',
        follow_up_eligibility_gate: 'follow_up_eligibility_gate',
        human_handover: 'human_handover',
        [END]: END,
      }
    )
    .addConditionalEdges(
      'follow_up_eligibility_gate',
      (state: PipelineState) => {
        if (state.followUpEligibility?.allowed) return 'follow_up_strategy'
        if (
          state.followUpEligibility?.reasonCode === 'HUMAN_REVIEW_REQUIRED' ||
          state.followUpEligibility?.reasonCode === 'HUMAN_HANDOVER_ACTIVE'
        ) {
          return 'human_handover'
        }
        return END
      },
      {
        follow_up_strategy: 'follow_up_strategy',
        human_handover: 'human_handover',
        [END]: END,
      }
    )
    .addEdge('booking_assistant', END)
    .addEdge('follow_up_strategy', END)
    .addEdge('human_handover', END)
    .compile()
}

export interface OnboardingPipelineInput {
  businessName: string
  industry?: string
  websiteUrl?: string
  websiteText?: string
  documentTexts?: Array<{ title: string; content: string }>
  funnelObjective?: string
  funnelDirection?: FunnelStrategyInput['direction']
  funnelChannel?: FunnelStrategyInput['channel']
}

export interface OnboardingPipelineResult {
  orchestrationEngine: 'langgraph'
  validationStatus: 'validated' | 'fallback'
  analysis?: BusinessAnalysisOutput
  funnelStrategy?: FunnelStrategyOutput
  requiresClientApproval: boolean
  trace: AgentTraceStep[]
  totalInputTokens: number
  totalOutputTokens: number
}

const OnboardingPipelineAnnotation = Annotation.Root({
  ctx: Annotation<AgentContext>,
  input: Annotation<OnboardingPipelineInput>,
  analysis: Annotation<BusinessAnalysisOutput | undefined>,
  funnelStrategy: Annotation<FunnelStrategyOutput | undefined>,
  totalInputTokens: Annotation<number>({
    reducer: (prev, next) => prev + next,
    default: () => 0,
  }),
  totalOutputTokens: Annotation<number>({
    reducer: (prev, next) => prev + next,
    default: () => 0,
  }),
  trace: Annotation<AgentTraceStep[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
  usedFallback: Annotation<boolean>({
    reducer: (prev, next) => prev || next,
    default: () => false,
  }),
})

type OnboardingState = typeof OnboardingPipelineAnnotation.State

function buildOnboardingPipelineGraph() {
  return new StateGraph(OnboardingPipelineAnnotation)
    .addNode('policy_guard', (state: OnboardingState) => {
      assertAgentPolicy('business-analysis', state.ctx)
      return {
        trace: [{ node: 'policy_guard', status: 'completed' as const, detail: 'Onboarding policy verified' }],
      }
    })
    .addNode('business_analysis', async (state: OnboardingState) => {
      const analysisInput: BusinessAnalysisInput = {
        businessName: state.input.businessName,
        industry: state.analysis?.industry || state.input.industry || 'General Business',
        websiteUrl: state.input.websiteUrl,
        websiteText: state.input.websiteText ?? '',
        documentTexts: state.input.documentTexts ?? [],
      }
      const res = await runBusinessAnalysisAgent(withCalibratedThinking('business-analysis', state.ctx, analysisInput, 0), analysisInput)
      return {
        analysis: res.output,
        usedFallback: res.validationStatus === 'fallback',
        totalInputTokens: res.inputTokens,
        totalOutputTokens: res.outputTokens,
        trace: [{ node: 'business-analysis', status: 'completed' as const, detail: `Extracted ${res.output.offerings.length} offerings` }],
      }
    })
    .addNode('funnel_strategy', async (state: OnboardingState) => {
      const funnelInput: FunnelStrategyInput = {
        objective: state.input.funnelObjective ?? 'Capture and qualify inbound enquiries',
        direction: state.input.funnelDirection ?? 'inbound',
        channel: state.input.funnelChannel ?? 'whatsapp',
        industry: state.analysis?.industry || state.input.industry || 'General Business',
      }
      const calibratedCtx = withCalibratedThinking('funnel-strategy', state.ctx, funnelInput, 1)
      assertAgentPolicy('funnel-strategy', calibratedCtx)
      const res = await runFunnelStrategyAgent(calibratedCtx, funnelInput)
      return {
        funnelStrategy: res.output,
        usedFallback: res.validationStatus === 'fallback',
        totalInputTokens: res.inputTokens,
        totalOutputTokens: res.outputTokens,
        trace: [{ node: 'funnel-strategy', status: 'completed' as const, detail: `Designed ${res.output.suggested_name}` }],
      }
    })
    .addEdge(START, 'policy_guard')
    .addEdge('policy_guard', 'business_analysis')
    .addConditionalEdges(
      'business_analysis',
      (state: OnboardingState) => (state.input.funnelObjective && state.ctx.dnaApproved ? 'funnel_strategy' : END),
      { funnel_strategy: 'funnel_strategy', [END]: END }
    )
    .addEdge('funnel_strategy', END)
    .compile()
}

export interface RecoveryPipelineInput {
  leadId?: string
  leadName: string
  appointmentTitle?: string
  missedAt: string
  verifiedNoShow: boolean
  optedOut?: boolean
  suppressed?: boolean
  channelConsent?: boolean
  emailConsent?: boolean
  whatsappConsent?: boolean
  hasConfirmedAppointment?: boolean
  attemptNumber?: number
  channel?: 'whatsapp' | 'email'
  messagesSentLast24h?: number
  maxMessagesPer24h?: number
  currentHourUtc?: number
  quietHoursStartUtc?: number
  quietHoursEndUtc?: number
  ignoreQuietHours?: boolean
  workspaceAutomationEnabled?: boolean
}

export interface RecoveryPipelineResult {
  orchestrationEngine: 'langgraph'
  validationStatus: 'validated' | 'fallback'
  noShowRecovery?: NoShowRecoveryOutput
  followUp?: FollowUpStrategyOutput
  followUpEligibility?: PolicyDecision<FollowUpPolicyReasonCode>
  eligibleForOutreach: boolean
  trace: AgentTraceStep[]
  totalInputTokens: number
  totalOutputTokens: number
}

const RecoveryPipelineAnnotation = Annotation.Root({
  ctx: Annotation<AgentContext>,
  input: Annotation<RecoveryPipelineInput>,
  noShowRecovery: Annotation<NoShowRecoveryOutput | undefined>,
  followUp: Annotation<FollowUpStrategyOutput | undefined>,
  followUpEligibility: Annotation<PolicyDecision<FollowUpPolicyReasonCode> | undefined>,
  totalInputTokens: Annotation<number>({
    reducer: (prev, next) => prev + next,
    default: () => 0,
  }),
  totalOutputTokens: Annotation<number>({
    reducer: (prev, next) => prev + next,
    default: () => 0,
  }),
  trace: Annotation<AgentTraceStep[]>({
    reducer: (prev, next) => [...prev, ...next],
    default: () => [],
  }),
  usedFallback: Annotation<boolean>({
    reducer: (prev, next) => prev || next,
    default: () => false,
  }),
})

type RecoveryState = typeof RecoveryPipelineAnnotation.State

function buildRecoveryPipelineGraph() {
  return new StateGraph(RecoveryPipelineAnnotation)
    .addNode('policy_guard', (state: RecoveryState) => {
      assertAgentPolicy('no-show-recovery', state.ctx)
      return {
        trace: [{ node: 'policy_guard', status: 'completed' as const, detail: 'Recovery policy verified' }],
      }
    })
    .addNode('recovery_preflight_gate', (state: RecoveryState) => {
      const channel = state.input.channel ?? 'whatsapp'
      const channelConsent = channel === 'email'
        ? state.input.emailConsent ?? (state.input.channel === 'email' ? state.input.channelConsent : undefined)
        : state.input.whatsappConsent ?? (state.input.channel === undefined || state.input.channel === 'whatsapp' ? state.input.channelConsent : undefined)
      const decision = canProceedToFollowUp({
        channel,
        optedOut: Boolean(state.input.optedOut),
        suppressed: Boolean(state.input.suppressed),
        hasConsent: channelConsent,
        hasConfirmedAppointment: Boolean(state.input.hasConfirmedAppointment),
        messagesSentLast24h: state.input.messagesSentLast24h,
        maxMessagesPer24h: state.input.maxMessagesPer24h,
        attemptsSoFar: Math.max(0, (state.input.attemptNumber ?? 1) - 1),
        maxAttempts: 3,
        currentHourUtc: state.input.currentHourUtc,
        quietHoursStartUtc: state.input.quietHoursStartUtc,
        quietHoursEndUtc: state.input.quietHoursEndUtc,
        ignoreQuietHours: state.input.ignoreQuietHours,
        workspaceAutomationEnabled: state.input.workspaceAutomationEnabled,
      })
      const blockedOutput: NoShowRecoveryOutput | undefined = decision.allowed
        ? undefined
        : {
            eligible: false,
            suppression_reason: decision.reasonCode.toLowerCase(),
            recovery_status: 'suppressed',
            recommended_channel: channel,
            message_body: '',
            offer_reschedule: false,
            confidence: 1,
          }
      return {
        followUpEligibility: decision,
        ...(blockedOutput ? { noShowRecovery: blockedOutput } : {}),
        trace: [{
          node: 'recovery_preflight_gate',
          status: 'completed' as const,
          detail: `allowed=${decision.allowed} (${decision.reasonCode}) channel=${channel}`,
        }],
      }
    })
    .addNode('no_show_recovery', async (state: RecoveryState) => {
      const recoveryInput: NoShowRecoveryInput = {
        leadName: state.input.leadName,
        appointmentTitle: state.input.appointmentTitle ?? 'Appointment',
        missedAt: state.input.missedAt,
        verifiedNoShow: state.input.verifiedNoShow,
        optedOut: Boolean(state.input.optedOut),
        attemptNumber: state.input.attemptNumber ?? 1,
        channel: state.input.channel ?? 'whatsapp',
      }
      const res = await runNoShowRecoveryAgent(withCalibratedThinking('no-show-recovery', state.ctx, recoveryInput, 0), recoveryInput)
      return {
        noShowRecovery: res.output,
        usedFallback: res.validationStatus === 'fallback',
        totalInputTokens: res.inputTokens,
        totalOutputTokens: res.outputTokens,
        trace: [{ node: 'no-show-recovery', status: 'completed' as const, detail: `status=${res.output.recovery_status}` }],
      }
    })
    .addNode('recovery_eligibility_gate', (state: RecoveryState) => {
      const recommendedChannel = state.noShowRecovery?.recommended_channel ?? state.input.channel ?? 'whatsapp'
      const channelConsent = recommendedChannel === 'email'
        ? state.input.emailConsent ?? (state.input.channel === 'email' ? state.input.channelConsent : undefined)
        : state.input.whatsappConsent ?? (state.input.channel === undefined || state.input.channel === 'whatsapp' ? state.input.channelConsent : undefined)
      const attemptNumber = state.input.attemptNumber ?? 1
      const decision = canProceedToFollowUp({
        channel: recommendedChannel,
        optedOut: Boolean(state.input.optedOut),
        suppressed: Boolean(state.input.suppressed),
        hasConsent: channelConsent,
        hasConfirmedAppointment: Boolean(state.input.hasConfirmedAppointment),
        messagesSentLast24h: state.input.messagesSentLast24h,
        maxMessagesPer24h: state.input.maxMessagesPer24h,
        attemptsSoFar: Math.max(0, attemptNumber - 1),
        maxAttempts: 3,
        currentHourUtc: state.input.currentHourUtc,
        quietHoursStartUtc: state.input.quietHoursStartUtc,
        quietHoursEndUtc: state.input.quietHoursEndUtc,
        ignoreQuietHours: state.input.ignoreQuietHours,
        workspaceAutomationEnabled: state.input.workspaceAutomationEnabled,
      })
      return {
        followUpEligibility: decision,
        trace: [{
          node: 'recovery_eligibility_gate',
          status: 'completed' as const,
          detail: `allowed=${decision.allowed} (${decision.reasonCode}) channel=${recommendedChannel}`,
        }],
      }
    })
    .addEdge(START, 'policy_guard')
    .addEdge('policy_guard', 'recovery_preflight_gate')
    .addConditionalEdges(
      'recovery_preflight_gate',
      (state: RecoveryState) => (state.followUpEligibility?.allowed ? 'no_show_recovery' : END),
      { no_show_recovery: 'no_show_recovery', [END]: END }
    )
    .addConditionalEdges(
      'no_show_recovery',
      (state: RecoveryState) => (state.noShowRecovery?.eligible ? 'recovery_eligibility_gate' : END),
      { recovery_eligibility_gate: 'recovery_eligibility_gate', [END]: END }
    )
    .addEdge('recovery_eligibility_gate', END)
    .compile()
}

const compiledLeadPipelineGraph = buildLeadPipelineGraph()
const compiledOnboardingPipelineGraph = buildOnboardingPipelineGraph()
const compiledRecoveryPipelineGraph = buildRecoveryPipelineGraph()

export async function runLeadPipelineGraph(
  ctx: AgentContext,
  input: LeadPipelineInput
): Promise<LeadPipelineResult> {
  const finalState = await compiledLeadPipelineGraph.invoke({
    ctx,
    input,
    qualification: undefined,
    scoring: undefined,
    qualificationStatus: undefined,
    qualificationScore: undefined,
    scoreBreakdown: undefined,
    qualificationReasons: undefined,
    missingInformation: undefined,
    dnaVersion: ctx.dnaVersion ?? null,
    dnaEvaluation: undefined,
    conversation: undefined,
    booking: undefined,
    followUp: undefined,
    bookingEligibility: undefined,
    bookingValidationStatus: undefined,
    followUpEligibility: undefined,
    handoverDecision: undefined,
    conversationVisited: false,
    bookingGateChecked: false,
    nextStep: 'follow_up',
    totalInputTokens: 0,
    totalOutputTokens: 0,
    trace: [],
  })

  return {
    orchestrationEngine: 'langgraph',
    validationStatus: finalState.usedFallback ? 'fallback' : 'validated',
    leadId: input.leadId,
    conversationId: input.conversationId,
    qualification: finalState.qualification,
    scoring: finalState.scoring,
    qualificationStatus: finalState.qualificationStatus,
    qualificationScore: finalState.qualificationScore,
    scoreBreakdown: finalState.scoreBreakdown,
    qualificationReasons: finalState.qualificationReasons,
    missingInformation: finalState.missingInformation,
    dnaVersion: finalState.dnaVersion ?? ctx.dnaVersion ?? null,
    dnaEvaluation: finalState.dnaEvaluation,
    conversation: finalState.conversation,
    booking: finalState.booking,
    followUp: finalState.followUp,
    bookingEligibility: finalState.bookingEligibility,
    bookingValidationStatus: finalState.bookingValidationStatus,
    followUpEligibility: finalState.followUpEligibility,
    handoverDecision: finalState.handoverDecision,
    nextStep: finalState.nextStep,
    trace: finalState.trace,
    totalInputTokens: finalState.totalInputTokens,
    totalOutputTokens: finalState.totalOutputTokens,
  }
}

export async function runOnboardingPipelineGraph(
  ctx: AgentContext,
  input: OnboardingPipelineInput
): Promise<OnboardingPipelineResult> {
  const finalState = await compiledOnboardingPipelineGraph.invoke({
    ctx,
    input,
    analysis: undefined,
    funnelStrategy: undefined,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    trace: [],
  })

  return {
    orchestrationEngine: 'langgraph',
    validationStatus: finalState.usedFallback ? 'fallback' : 'validated',
    analysis: finalState.analysis,
    funnelStrategy: finalState.funnelStrategy,
    requiresClientApproval: true,
    trace: finalState.trace,
    totalInputTokens: finalState.totalInputTokens,
    totalOutputTokens: finalState.totalOutputTokens,
  }
}

export async function runRecoveryPipelineGraph(
  ctx: AgentContext,
  input: RecoveryPipelineInput
): Promise<RecoveryPipelineResult> {
  const finalState = await compiledRecoveryPipelineGraph.invoke({
    ctx,
    input,
    noShowRecovery: undefined,
    followUp: undefined,
    followUpEligibility: undefined,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    trace: [],
  })

  return {
    orchestrationEngine: 'langgraph',
    validationStatus: finalState.usedFallback ? 'fallback' : 'validated',
    noShowRecovery: finalState.noShowRecovery && finalState.noShowRecovery.eligible && finalState.followUpEligibility && !finalState.followUpEligibility.allowed
      ? {
          ...finalState.noShowRecovery,
          eligible: false,
          suppression_reason: finalState.followUpEligibility.reasonCode.toLowerCase(),
          recovery_status: 'suppressed',
          message_body: '',
          offer_reschedule: false,
        }
      : finalState.noShowRecovery,
    followUp: finalState.followUp,
    followUpEligibility: finalState.followUpEligibility,
    eligibleForOutreach: Boolean(finalState.noShowRecovery?.eligible && finalState.followUpEligibility?.allowed),
    trace: finalState.trace,
    totalInputTokens: finalState.totalInputTokens,
    totalOutputTokens: finalState.totalOutputTokens,
  }
}
