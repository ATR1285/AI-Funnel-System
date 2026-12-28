import type { AutomationPolicyDecision, AutomationPolicyInput } from '../types.ts'

export function isWithinQuietHours(hourUtc: number, startUtc: number, endUtc: number): boolean {
  if (startUtc === endUtc) return false
  if (startUtc < endUtc) return hourUtc >= startUtc && hourUtc < endUtc
  return hourUtc >= startUtc || hourUtc < endUtc
}

export function evaluateAutomationPolicy(input: AutomationPolicyInput): AutomationPolicyDecision {
  if (input.optedOut || input.suppressed) {
    return { allowed: false, deliveryMode: input.isDemoWorkspace ? 'simulated' : 'live', action: 'block', reason: 'contact_opted_out' }
  }

  if (input.channel !== 'internal' && input.hasConsent !== true) {
    return { allowed: false, deliveryMode: input.isDemoWorkspace ? 'simulated' : 'live', action: 'block', reason: 'missing_channel_consent' }
  }

  if (input.conversationStatus === 'waiting_human' && input.channel !== 'internal') {
    return { allowed: false, deliveryMode: input.isDemoWorkspace ? 'simulated' : 'live', action: 'stop', reason: 'human_handover_active' }
  }

  if (input.hasConfirmedAppointment && input.channel !== 'internal') {
    return { allowed: false, deliveryMode: input.isDemoWorkspace ? 'simulated' : 'live', action: 'stop', reason: 'appointment_already_confirmed' }
  }

  const sent24h = input.messagesSentLast24h ?? 0
  const max24h = input.maxMessagesPer24h ?? 5
  if (input.channel !== 'internal' && sent24h >= max24h) {
    return { allowed: false, deliveryMode: input.isDemoWorkspace ? 'simulated' : 'live', action: 'block', reason: 'frequency_cap_exceeded' }
  }

  if (!input.ignoreQuietHours && input.channel !== 'internal' && input.quietHoursStartUtc !== undefined && input.quietHoursEndUtc !== undefined) {
    const hour = input.currentHourUtc ?? new Date().getUTCHours()
    if (isWithinQuietHours(hour, input.quietHoursStartUtc, input.quietHoursEndUtc)) {
      return { allowed: false, deliveryMode: input.isDemoWorkspace ? 'simulated' : 'live', action: 'defer', reason: 'quiet_hours' }
    }
  }

  return {
    allowed: true,
    deliveryMode: input.isDemoWorkspace ? 'simulated' : 'live',
    action: 'execute',
  }
}

export type PolicyDecision<TCode extends string = string> = {
  allowed: boolean
  reasonCode: TCode
  reason: string
  metadata: Record<string, unknown>
}

export type BookingPolicyReasonCode =
  | 'ALLOWED'
  | 'OPTED_OUT'
  | 'SUPPRESSED'
  | 'WORKSPACE_INVALID'
  | 'DNA_NOT_APPROVED'
  | 'NOT_QUALIFIED'
  | 'SCORE_BELOW_THRESHOLD'
  | 'HUMAN_REVIEW_REQUIRED'
  | 'MISSING_CHANNEL_CONSENT'
  | 'ALREADY_BOOKED'
  | 'BOOKING_CONFIG_INVALID'
  | 'LIFECYCLE_BLOCKED'

export interface BookingEligibilityPolicyInput {
  qualificationStatus?: string | null
  score?: number | null
  autoBookThreshold?: number
  requiresHuman?: boolean
  optedOut?: boolean
  suppressed?: boolean
  channelConsent?: boolean
  hasConfirmedAppointment?: boolean
  workspaceId?: string | null
  dnaApproved?: boolean
  bookingConfigValid?: boolean
  leadLifecycleStage?: string | null
}

const BOOKING_BLOCKED_STAGES = new Set(['DISQUALIFIED', 'LOST', 'WON', 'ARCHIVED'])

/**
 * Deterministic single source of truth for booking eligibility.
 * Every route into platform booking validation must pass through this function.
 */
export function canProceedToBooking(
  input: BookingEligibilityPolicyInput
): PolicyDecision<BookingPolicyReasonCode> {
  const threshold = input.autoBookThreshold ?? 75
  const score = input.score ?? 0
  const baseMeta = {
    qualificationStatus: input.qualificationStatus ?? null,
    score,
    autoBookThreshold: threshold,
    leadLifecycleStage: input.leadLifecycleStage ?? null,
  }

  if (!input.workspaceId || !input.workspaceId.trim()) {
    return {
      allowed: false,
      reasonCode: 'WORKSPACE_INVALID',
      reason: 'A valid workspace is required before booking.',
      metadata: baseMeta,
    }
  }
  if (!input.dnaApproved) {
    return {
      allowed: false,
      reasonCode: 'DNA_NOT_APPROVED',
      reason: 'Approved Business DNA is required before booking.',
      metadata: baseMeta,
    }
  }
  if (input.optedOut) {
    return {
      allowed: false,
      reasonCode: 'OPTED_OUT',
      reason: 'Lead has opted out of communication.',
      metadata: baseMeta,
    }
  }
  if (input.suppressed) {
    return {
      allowed: false,
      reasonCode: 'SUPPRESSED',
      reason: 'Lead is on the suppression list.',
      metadata: baseMeta,
    }
  }
  if (input.requiresHuman || input.qualificationStatus === 'needs_human_review') {
    return {
      allowed: false,
      reasonCode: 'HUMAN_REVIEW_REQUIRED',
      reason: 'Lead requires human review before booking.',
      metadata: baseMeta,
    }
  }
  if (input.leadLifecycleStage && BOOKING_BLOCKED_STAGES.has(input.leadLifecycleStage.toUpperCase())) {
    return {
      allowed: false,
      reasonCode: 'LIFECYCLE_BLOCKED',
      reason: `Lead lifecycle stage "${input.leadLifecycleStage}" does not permit booking.`,
      metadata: baseMeta,
    }
  }
  if (input.qualificationStatus !== 'qualified') {
    return {
      allowed: false,
      reasonCode: 'NOT_QUALIFIED',
      reason: `Lead qualification status "${input.qualificationStatus ?? 'unknown'}" is not qualified for booking.`,
      metadata: baseMeta,
    }
  }
  if (score < threshold) {
    return {
      allowed: false,
      reasonCode: 'SCORE_BELOW_THRESHOLD',
      reason: `Lead score ${score} is below booking threshold ${threshold}.`,
      metadata: baseMeta,
    }
  }
  if (input.channelConsent === false) {
    return {
      allowed: false,
      reasonCode: 'MISSING_CHANNEL_CONSENT',
      reason: 'Channel-specific consent is required before booking.',
      metadata: baseMeta,
    }
  }
  if (input.hasConfirmedAppointment) {
    return {
      allowed: false,
      reasonCode: 'ALREADY_BOOKED',
      reason: 'Lead already has a confirmed appointment.',
      metadata: baseMeta,
    }
  }
  if (input.bookingConfigValid === false) {
    return {
      allowed: false,
      reasonCode: 'BOOKING_CONFIG_INVALID',
      reason: 'Workspace booking configuration is invalid or inactive.',
      metadata: baseMeta,
    }
  }

  return {
    allowed: true,
    reasonCode: 'ALLOWED',
    reason: 'Lead meets all deterministic booking eligibility requirements.',
    metadata: baseMeta,
  }
}

export type FollowUpPolicyReasonCode =
  | 'ALLOWED'
  | 'OPTED_OUT'
  | 'SUPPRESSED'
  | 'DISQUALIFIED'
  | 'HUMAN_REVIEW_REQUIRED'
  | 'LIFECYCLE_BLOCKED'
  | 'AUTOMATION_DISABLED'
  | 'MISSING_CHANNEL_CONSENT'
  | 'ALREADY_BOOKED'
  | 'FREQUENCY_CAP_EXCEEDED'
  | 'QUIET_HOURS'
  | 'HUMAN_HANDOVER_ACTIVE'

export interface FollowUpEligibilityPolicyInput {
  channel: 'email' | 'whatsapp' | 'instagram' | 'messenger' | 'internal'
  qualificationStatus?: string | null
  leadLifecycleStage?: string | null
  requiresHuman?: boolean
  optedOut?: boolean
  suppressed?: boolean
  hasConsent?: boolean
  conversationStatus?: 'open' | 'waiting_human' | 'closed'
  hasConfirmedAppointment?: boolean
  messagesSentLast24h?: number
  maxMessagesPer24h?: number
  attemptsSoFar?: number
  maxAttempts?: number
  currentHourUtc?: number
  quietHoursStartUtc?: number
  quietHoursEndUtc?: number
  ignoreQuietHours?: boolean
  workspaceAutomationEnabled?: boolean
  isDemoWorkspace?: boolean
}

const FOLLOW_UP_BLOCKED_STAGES = new Set(['DISQUALIFIED', 'LOST', 'WON', 'ARCHIVED', 'UNQUALIFIED'])

/**
 * Deterministic single source of truth for follow-up eligibility.
 * Reuses evaluateAutomationPolicy() so consent, handover, frequency, and quiet hours stay centralized.
 */
export function canProceedToFollowUp(
  input: FollowUpEligibilityPolicyInput
): PolicyDecision<FollowUpPolicyReasonCode> {
  const maxAttempts = input.maxAttempts ?? 5
  const attemptsSoFar = input.attemptsSoFar ?? 0
  const baseMeta = {
    channel: input.channel,
    qualificationStatus: input.qualificationStatus ?? null,
    leadLifecycleStage: input.leadLifecycleStage ?? null,
    attemptsSoFar,
    maxAttempts,
  }

  if (input.workspaceAutomationEnabled === false) {
    return {
      allowed: false,
      reasonCode: 'AUTOMATION_DISABLED',
      reason: 'Workspace automation configuration disables follow-up execution.',
      metadata: baseMeta,
    }
  }
  if (input.optedOut) {
    return {
      allowed: false,
      reasonCode: 'OPTED_OUT',
      reason: 'Lead has opted out of automated follow-ups.',
      metadata: baseMeta,
    }
  }
  if (input.suppressed) {
    return {
      allowed: false,
      reasonCode: 'SUPPRESSED',
      reason: 'Lead is on the suppression list.',
      metadata: baseMeta,
    }
  }
  if (input.qualificationStatus === 'disqualified' || input.qualificationStatus === 'unqualified') {
    return {
      allowed: false,
      reasonCode: 'DISQUALIFIED',
      reason: 'Disqualified leads cannot receive automated follow-ups.',
      metadata: baseMeta,
    }
  }
  if (input.requiresHuman || input.qualificationStatus === 'needs_human_review') {
    return {
      allowed: false,
      reasonCode: 'HUMAN_REVIEW_REQUIRED',
      reason: 'Lead awaiting human review cannot receive automated follow-ups.',
      metadata: baseMeta,
    }
  }
  if (input.leadLifecycleStage && FOLLOW_UP_BLOCKED_STAGES.has(input.leadLifecycleStage.toUpperCase())) {
    return {
      allowed: false,
      reasonCode: 'LIFECYCLE_BLOCKED',
      reason: `Lead lifecycle stage "${input.leadLifecycleStage}" blocks automated follow-up.`,
      metadata: baseMeta,
    }
  }
  if (attemptsSoFar >= maxAttempts) {
    return {
      allowed: false,
      reasonCode: 'FREQUENCY_CAP_EXCEEDED',
      reason: `Follow-up attempt cap (${maxAttempts}) reached.`,
      metadata: baseMeta,
    }
  }

  const baseDecision = evaluateAutomationPolicy({
    channel: input.channel,
    // Consent is an authorization signal: missing/unknown must fail closed.
    hasConsent: input.hasConsent ?? false,
    optedOut: Boolean(input.optedOut),
    suppressed: Boolean(input.suppressed),
    conversationStatus: input.conversationStatus,
    hasConfirmedAppointment: input.hasConfirmedAppointment,
    messagesSentLast24h: input.messagesSentLast24h,
    maxMessagesPer24h: input.maxMessagesPer24h,
    currentHourUtc: input.currentHourUtc,
    quietHoursStartUtc: input.quietHoursStartUtc,
    quietHoursEndUtc: input.quietHoursEndUtc,
    ignoreQuietHours: input.ignoreQuietHours,
    isDemoWorkspace: input.isDemoWorkspace,
  })

  if (!baseDecision.allowed) {
    const codeMap: Record<string, FollowUpPolicyReasonCode> = {
      contact_opted_out: 'OPTED_OUT',
      missing_channel_consent: 'MISSING_CHANNEL_CONSENT',
      human_handover_active: 'HUMAN_HANDOVER_ACTIVE',
      appointment_already_confirmed: 'ALREADY_BOOKED',
      frequency_cap_exceeded: 'FREQUENCY_CAP_EXCEEDED',
      quiet_hours: 'QUIET_HOURS',
    }
    return {
      allowed: false,
      reasonCode: codeMap[baseDecision.reason ?? ''] ?? 'LIFECYCLE_BLOCKED',
      reason: `Follow-up blocked by automation policy: ${baseDecision.reason ?? 'policy_blocked'}.`,
      metadata: { ...baseMeta, action: baseDecision.action, deliveryMode: baseDecision.deliveryMode },
    }
  }

  return {
    allowed: true,
    reasonCode: 'ALLOWED',
    reason: 'Lead meets all deterministic follow-up eligibility requirements.',
    metadata: { ...baseMeta, deliveryMode: baseDecision.deliveryMode },
  }
}

export type HumanHandoverReasonCode =
  | 'NONE'
  | 'QUALIFICATION_HUMAN_REVIEW'
  | 'INVALID_QUALIFICATION_OUTPUT'
  | 'CONVERSATION_REQUESTED_HUMAN'
  | 'POLICY_VIOLATION_REVIEW'
  | 'REPEATED_AGENT_FAILURE'
  | 'BOOKING_VALIDATION_ERROR'

export function shouldHandoverToHuman(input: {
  qualificationStatus?: string | null
  qualificationValid?: boolean
  requiresHuman?: boolean
  policyRequiresReview?: boolean
  agentFailures?: number
  bookingValidationStatus?: string | null
}): PolicyDecision<HumanHandoverReasonCode> {
  if (input.qualificationValid === false) {
    return {
      allowed: true,
      reasonCode: 'INVALID_QUALIFICATION_OUTPUT',
      reason: 'Qualification output was invalid or incomplete; routing to human handover.',
      metadata: {},
    }
  }
  if (input.qualificationStatus === 'needs_human_review') {
    return {
      allowed: true,
      reasonCode: 'QUALIFICATION_HUMAN_REVIEW',
      reason: 'Qualification explicitly requires human review.',
      metadata: {},
    }
  }
  if (input.requiresHuman) {
    return {
      allowed: true,
      reasonCode: 'CONVERSATION_REQUESTED_HUMAN',
      reason: 'Conversation or agent requested human handover.',
      metadata: {},
    }
  }
  if (input.policyRequiresReview) {
    return {
      allowed: true,
      reasonCode: 'POLICY_VIOLATION_REVIEW',
      reason: 'Policy check flagged manual review.',
      metadata: {},
    }
  }
  if ((input.agentFailures ?? 0) >= 2) {
    return {
      allowed: true,
      reasonCode: 'REPEATED_AGENT_FAILURE',
      reason: 'Repeated agent failures require human intervention.',
      metadata: { agentFailures: input.agentFailures },
    }
  }
  if (
    input.bookingValidationStatus === 'calendar_api_failure' ||
    input.bookingValidationStatus === 'database_failure' ||
    input.bookingValidationStatus === 'timeout' ||
    input.bookingValidationStatus === 'invalid_config'
  ) {
    return {
      allowed: true,
      reasonCode: 'BOOKING_VALIDATION_ERROR',
      reason: `Booking validation returned "${input.bookingValidationStatus}"; escalating to human handover.`,
      metadata: { bookingValidationStatus: input.bookingValidationStatus },
    }
  }

  return {
    allowed: false,
    reasonCode: 'NONE',
    reason: 'No human handover trigger active.',
    metadata: {},
  }
}
