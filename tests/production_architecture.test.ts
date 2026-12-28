import test from 'node:test'
import assert from 'node:assert/strict'
import {
  canProceedToBooking,
  canProceedToFollowUp,
  shouldHandoverToHuman,
} from '../packages/automations/src/index.ts'
import { runLeadPipelineGraph } from '../packages/ai-agents/src/orchestration/pipeline-graph.ts'
import { runBookingAssistantAgent } from '../packages/ai-agents/src/agents/booking-assistant.ts'
import type { AgentContext } from '../packages/ai-agents/src/types.ts'
import {
  DEFAULT_BOOKING_SETTINGS,
  validatePlatformBookingSlot,
  reconcileBookingOutcome,
  type WorkspaceBookingConfig,
} from '../worker/src/booking.ts'
import { makeAgentContext } from './helpers/agent-context.ts'
import app from '../worker/src/app.ts'

const baseCtx: AgentContext = makeAgentContext('ws-test-prod-arch', {
  leadId: 'lead-arch-1',
  conversationId: 'conv-arch-1',
})

const demoEnv = { DEMO_MODE: 'true', APP_ORIGIN: 'http://localhost:5173' }
const clientHeaders = {
  'content-type': 'application/json',
  authorization: 'Bearer buildicy-session-client-token',
}

const baseBookingConfig: WorkspaceBookingConfig = {
  workspace_id: 'ws-test-prod-arch',
  booking_url: 'https://cal.example.com/buildicy',
  timezone: 'UTC',
  booking_settings: {
    ...DEFAULT_BOOKING_SETTINGS,
    appointment_duration_minutes: 30,
    buffer_minutes: 0,
    min_advance_minutes: 0,
    max_advance_days: 365,
  },
  active: true,
}

// ---------------------------------------------------------------------------
// Phase 1: Business Policy Layer (Layer 2)
// ---------------------------------------------------------------------------

test('Phase 1 Policy — canProceedToBooking covers all eligibility and block rules', () => {
  const baseEligible = {
    workspaceId: 'ws-1',
    dnaApproved: true,
    qualificationStatus: 'qualified',
    score: 85,
    autoBookThreshold: 75,
    optedOut: false,
    suppressed: false,
    channelConsent: true,
    hasConfirmedAppointment: false,
    bookingConfigValid: true,
    leadLifecycleStage: 'QUALIFIED',
  }

  assert.equal(canProceedToBooking(baseEligible).allowed, true)
  assert.equal(canProceedToBooking(baseEligible).reasonCode, 'ALLOWED')

  assert.equal(canProceedToBooking({ ...baseEligible, workspaceId: '' }).reasonCode, 'WORKSPACE_INVALID')
  assert.equal(canProceedToBooking({ ...baseEligible, dnaApproved: false }).reasonCode, 'DNA_NOT_APPROVED')
  assert.equal(canProceedToBooking({ ...baseEligible, optedOut: true }).reasonCode, 'OPTED_OUT')
  assert.equal(canProceedToBooking({ ...baseEligible, suppressed: true }).reasonCode, 'SUPPRESSED')
  assert.equal(canProceedToBooking({ ...baseEligible, requiresHuman: true }).reasonCode, 'HUMAN_REVIEW_REQUIRED')
  assert.equal(
    canProceedToBooking({ ...baseEligible, qualificationStatus: 'needs_human_review' }).reasonCode,
    'HUMAN_REVIEW_REQUIRED'
  )
  assert.equal(canProceedToBooking({ ...baseEligible, leadLifecycleStage: 'DISQUALIFIED' }).reasonCode, 'LIFECYCLE_BLOCKED')
  assert.equal(canProceedToBooking({ ...baseEligible, qualificationStatus: 'disqualified' }).reasonCode, 'NOT_QUALIFIED')
  assert.equal(canProceedToBooking({ ...baseEligible, qualificationStatus: 'needs_more_info' }).reasonCode, 'NOT_QUALIFIED')
  assert.equal(canProceedToBooking({ ...baseEligible, score: 60 }).reasonCode, 'SCORE_BELOW_THRESHOLD')
  assert.equal(canProceedToBooking({ ...baseEligible, channelConsent: false }).reasonCode, 'MISSING_CHANNEL_CONSENT')
  assert.equal(canProceedToBooking({ ...baseEligible, hasConfirmedAppointment: true }).reasonCode, 'ALREADY_BOOKED')
  assert.equal(canProceedToBooking({ ...baseEligible, bookingConfigValid: false }).reasonCode, 'BOOKING_CONFIG_INVALID')
})

test('Phase 1 Policy — canProceedToFollowUp covers all safeguard checks', () => {
  const baseFollowUp = {
    channel: 'whatsapp' as const,
    qualificationStatus: 'qualified',
    leadLifecycleStage: 'NURTURE',
    optedOut: false,
    suppressed: false,
    hasConsent: true,
    conversationStatus: 'open' as const,
    hasConfirmedAppointment: false,
    messagesSentLast24h: 0,
    maxMessagesPer24h: 3,
    attemptsSoFar: 0,
    maxAttempts: 5,
    currentHourUtc: 14,
    quietHoursStartUtc: 22,
    quietHoursEndUtc: 7,
    workspaceAutomationEnabled: true,
  }

  assert.equal(canProceedToFollowUp(baseFollowUp).allowed, true)
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, workspaceAutomationEnabled: false }).reasonCode, 'AUTOMATION_DISABLED')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, optedOut: true }).reasonCode, 'OPTED_OUT')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, suppressed: true }).reasonCode, 'SUPPRESSED')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, qualificationStatus: 'disqualified' }).reasonCode, 'DISQUALIFIED')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, qualificationStatus: 'needs_human_review' }).reasonCode, 'HUMAN_REVIEW_REQUIRED')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, leadLifecycleStage: 'WON' }).reasonCode, 'LIFECYCLE_BLOCKED')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, attemptsSoFar: 5 }).reasonCode, 'FREQUENCY_CAP_EXCEEDED')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, hasConsent: false }).reasonCode, 'MISSING_CHANNEL_CONSENT')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, conversationStatus: 'waiting_human' }).reasonCode, 'HUMAN_HANDOVER_ACTIVE')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, hasConfirmedAppointment: true }).reasonCode, 'ALREADY_BOOKED')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, messagesSentLast24h: 3 }).reasonCode, 'FREQUENCY_CAP_EXCEEDED')
  assert.equal(canProceedToFollowUp({ ...baseFollowUp, currentHourUtc: 23 }).reasonCode, 'QUIET_HOURS')
})

test('Phase 1 Policy — shouldHandoverToHuman detects all escalation triggers', () => {
  assert.equal(shouldHandoverToHuman({}).allowed, false)
  assert.equal(shouldHandoverToHuman({ qualificationValid: false }).reasonCode, 'INVALID_QUALIFICATION_OUTPUT')
  assert.equal(shouldHandoverToHuman({ qualificationStatus: 'needs_human_review' }).reasonCode, 'QUALIFICATION_HUMAN_REVIEW')
  assert.equal(shouldHandoverToHuman({ requiresHuman: true }).reasonCode, 'CONVERSATION_REQUESTED_HUMAN')
  assert.equal(shouldHandoverToHuman({ policyRequiresReview: true }).reasonCode, 'POLICY_VIOLATION_REVIEW')
  assert.equal(shouldHandoverToHuman({ agentFailures: 2 }).reasonCode, 'REPEATED_AGENT_FAILURE')
  assert.equal(shouldHandoverToHuman({ bookingValidationStatus: 'calendar_api_failure' }).reasonCode, 'BOOKING_VALIDATION_ERROR')
  assert.equal(shouldHandoverToHuman({ bookingValidationStatus: 'timeout' }).reasonCode, 'BOOKING_VALIDATION_ERROR')
})

// ---------------------------------------------------------------------------
// Phase 2: LangGraph Routing & Booking Assistant Hardening (Layer 1)
// ---------------------------------------------------------------------------

test('Phase 2 Routing — qualified high-score lead reaches booking assistant as pending only', async () => {
  const result = await runLeadPipelineGraph(baseCtx, {
    leadName: 'Qualified Lead',
    serviceInquiry: 'Waterfront Villa $2M within 30 days',
    budgetNumeric: 2_000_000,
    minimumBudget: 1_000_000,
    timelineDays: 30,
    bookingMode: 'connected_calendar',
    bookingValidationStatus: 'available',
    requestedSlot: '2026-12-28T10:00:00.000Z',
    availableSlots: ['2026-12-28T10:00:00.000Z'],
  })
  assert.equal(result.qualification?.classification, 'qualified')
  assert.equal(result.bookingEligibility?.allowed, true)
  assert.equal(result.nextStep, 'booking')
  assert.equal(result.booking?.action, 'create_pending_request')
  assert.notEqual(result.booking?.booking_status_to_set, 'confirmed')
})

test('Phase 2 Routing — booking-assistant never directly confirms a booking', async () => {
  const res = await runBookingAssistantAgent(baseCtx, {
    leadName: 'Test',
    bookingMode: 'connected_calendar',
    availableSlots: ['2026-12-28T10:00:00.000Z'],
    requestedSlot: '2026-12-28T10:00:00.000Z',
  })
  assert.equal(res.output.action, 'create_pending_request')
  assert.equal(res.output.booking_status_to_set, 'pending')
})

test('Phase 2 Routing — disqualified lead stops before scoring, booking, and follow-up', async () => {
  const result = await runLeadPipelineGraph(baseCtx, {
    leadName: 'Disqualified Lead',
    serviceInquiry: 'Need $100k studio',
    budgetNumeric: 100_000,
    minimumBudget: 1_000_000,
    timelineDays: 30,
    latestMessage: 'Please book me a call tomorrow!',
  })
  assert.equal(result.qualification?.classification, 'unqualified')
  assert.ok(result.scoring)
  assert.equal(result.conversation, undefined)
  assert.equal(result.booking, undefined)
  assert.equal(result.followUp, undefined)
  assert.equal(result.nextStep, 'human_handover')
})

test('Phase 2 Routing — opted-out or suppressed lead stops immediately at policy guard', async () => {
  const optedOutRes = await runLeadPipelineGraph(baseCtx, {
    leadName: 'OptOut',
    serviceInquiry: 'Villa $2M',
    budgetNumeric: 2_000_000,
    minimumBudget: 1_000_000,
    optedOut: true,
  })
  assert.equal(optedOutRes.nextStep, 'opt_out_stop')
  assert.equal(optedOutRes.scoring, undefined)
  assert.equal(optedOutRes.booking, undefined)

  const suppressedRes = await runLeadPipelineGraph(baseCtx, {
    leadName: 'Suppressed',
    serviceInquiry: 'Villa $2M',
    budgetNumeric: 2_000_000,
    minimumBudget: 1_000_000,
    suppressed: true,
  })
  assert.equal(suppressedRes.nextStep, 'opt_out_stop')
  assert.equal(suppressedRes.scoring, undefined)
  assert.equal(suppressedRes.booking, undefined)
})

test('Phase 2 Routing — booking validation failures escalate safely instead of booking', async () => {
  for (const status of ['calendar_api_failure', 'timeout', 'database_failure', 'invalid_config'] as const) {
    const result = await runLeadPipelineGraph(baseCtx, {
      leadName: 'BookingError',
      serviceInquiry: 'Waterfront Villa $2M within 30 days',
      budgetNumeric: 2_000_000,
      minimumBudget: 1_000_000,
      timelineDays: 30,
      bookingMode: 'connected_calendar',
      bookingValidationStatus: status,
      requestedSlot: '2026-12-28T10:00:00.000Z',
    })
    assert.equal(result.booking, undefined, `Expected no booking on ${status}`)
    assert.equal(result.nextStep, 'human_handover', `Expected human_handover on ${status}`)
  }
})

test('Phase 2 Routing — already confirmed appointment blocks booking and follow-up', async () => {
  const result = await runLeadPipelineGraph(baseCtx, {
    leadName: 'AlreadyBooked',
    serviceInquiry: 'Waterfront Villa $2M within 30 days',
    budgetNumeric: 2_000_000,
    minimumBudget: 1_000_000,
    timelineDays: 30,
    hasConfirmedAppointment: true,
    channelConsent: true,
  })
  assert.equal(result.bookingEligibility?.allowed, false)
  assert.equal(result.bookingEligibility?.reasonCode, 'ALREADY_BOOKED')
  assert.equal(result.booking, undefined)
  assert.equal(result.followUpEligibility?.allowed, false)
  assert.equal(result.followUpEligibility?.reasonCode, 'ALREADY_BOOKED')
  assert.equal(result.nextStep, 'follow_up_blocked')
})

test('Phase 2 Routing — missing info passes conversationHistory and never bypasses booking gate', async () => {
  const result = await runLeadPipelineGraph(baseCtx, {
    leadName: 'Incomplete',
    serviceInquiry: 'Interested in property',
    minimumBudget: 1_000_000,
    latestMessage: 'I want to book a viewing',
    conversationHistory: [{ sender_type: 'lead', content: 'Hi, I saw your ad.' }],
  })
  assert.equal(result.qualification?.classification, 'review')
  assert.equal(result.scoring, undefined)
  assert.equal(result.booking, undefined)
  assert.equal(result.bookingEligibility?.allowed, false)
})

test('Phase 2 Routing — low-score or capped follow-up is blocked cleanly', async () => {
  const result = await runLeadPipelineGraph(baseCtx, {
    leadName: 'CappedLead',
    serviceInquiry: 'Waterfront Villa $2M within 30 days',
    budgetNumeric: 2_000_000,
    minimumBudget: 1_000_000,
    timelineDays: 30,
    autoBookThreshold: 999,
    attemptsSoFar: 5,
  })
  assert.equal(result.bookingEligibility?.reasonCode, 'SCORE_BELOW_THRESHOLD')
  assert.equal(result.booking, undefined)
  assert.equal(result.followUpEligibility?.allowed, false)
  assert.equal(result.followUpEligibility?.reasonCode, 'FREQUENCY_CAP_EXCEEDED')
  assert.equal(result.followUp, undefined)
  assert.equal(result.nextStep, 'follow_up_blocked')
})

// ---------------------------------------------------------------------------
// Phase 3: Platform Booking Validation & Reconciliation (Layer 3)
// ---------------------------------------------------------------------------

test('Phase 3 Platform — validatePlatformBookingSlot handles all validation states', async () => {
  // Next Monday well in the future
  const validMondaySlot = '2027-01-04T10:00:00.000Z'

  const available = await validatePlatformBookingSlot({
    config: baseBookingConfig,
    bookingMode: 'connected_calendar',
    requestedSlotUtc: validMondaySlot,
    existingAppointments: [],
    checkExternalCalendar: async () => 'available',
  })
  assert.equal(available.status, 'available')
  assert.equal(available.allowedToBook, true)

  const dbConflict = await validatePlatformBookingSlot({
    config: baseBookingConfig,
    bookingMode: 'connected_calendar',
    requestedSlotUtc: validMondaySlot,
    existingAppointments: [
      {
        id: 'apt-existing-1',
        start_time: '2027-01-04T10:00:00.000Z',
        end_time: '2027-01-04T10:30:00.000Z',
        status: 'confirmed',
      },
    ],
  })
  assert.equal(dbConflict.status, 'slot_conflict')
  assert.equal(dbConflict.allowedToBook, false)

  const extConflict = await validatePlatformBookingSlot({
    config: baseBookingConfig,
    bookingMode: 'connected_calendar',
    requestedSlotUtc: validMondaySlot,
    existingAppointments: [],
    checkExternalCalendar: async () => 'conflict',
  })
  assert.equal(extConflict.status, 'slot_conflict')
  assert.equal(extConflict.allowedToBook, false)

  const duplicate = await validatePlatformBookingSlot({
    config: baseBookingConfig,
    bookingMode: 'connected_calendar',
    requestedSlotUtc: validMondaySlot,
    idempotencyKey: 'idem-123',
    existingIdempotencyKeys: new Set(['idem-123']),
    existingAppointments: [],
  })
  assert.equal(duplicate.status, 'duplicate_request')
  assert.equal(duplicate.allowedToBook, false)

  const manual = await validatePlatformBookingSlot({
    config: baseBookingConfig,
    bookingMode: 'manual',
    requestedSlotUtc: validMondaySlot,
    existingAppointments: [],
  })
  assert.equal(manual.status, 'manual_mode')
  assert.equal(manual.allowedToBook, false)

  const apiFail = await validatePlatformBookingSlot({
    config: baseBookingConfig,
    bookingMode: 'connected_calendar',
    requestedSlotUtc: validMondaySlot,
    existingAppointments: [],
    checkExternalCalendar: async () => {
      throw new Error('502 Bad Gateway')
    },
  })
  assert.equal(apiFail.status, 'calendar_api_failure')
  assert.equal(apiFail.allowedToBook, false)

  const timedOut = await validatePlatformBookingSlot({
    config: baseBookingConfig,
    bookingMode: 'connected_calendar',
    requestedSlotUtc: validMondaySlot,
    existingAppointments: [],
    calendarTimeoutMs: 25,
    checkExternalCalendar: async () =>
      new Promise<'available'>((resolve) => {
        setTimeout(() => resolve('available'), 200)
      }),
  })
  assert.equal(timedOut.status, 'timeout')
  assert.equal(timedOut.allowedToBook, false)

  const invalidCfg = await validatePlatformBookingSlot({
    config: { ...baseBookingConfig, active: false },
    bookingMode: 'connected_calendar',
    requestedSlotUtc: validMondaySlot,
    existingAppointments: [],
  })
  assert.equal(invalidCfg.status, 'invalid_config')
  assert.equal(invalidCfg.allowedToBook, false)
})

test('Phase 3 Platform — reconcileBookingOutcome prevents false confirmations', () => {
  const bothOk = reconcileBookingOutcome({ dbWriteOk: true, calendarWriteOk: true, bookingMode: 'connected_calendar' })
  assert.equal(bothOk.finalStatus, 'confirmed')
  assert.equal(bothOk.requiresHuman, false)

  const dbFailNoCal = reconcileBookingOutcome({ dbWriteOk: false, calendarWriteOk: false, bookingMode: 'connected_calendar' })
  assert.equal(dbFailNoCal.finalStatus, 'failed')
  assert.equal(dbFailNoCal.requiresHuman, false)

  const dbFailWithCal = reconcileBookingOutcome({ dbWriteOk: false, calendarWriteOk: true, bookingMode: 'connected_calendar' })
  assert.equal(dbFailWithCal.finalStatus, 'failed')
  assert.equal(dbFailWithCal.requiresHuman, true)

  const calFail = reconcileBookingOutcome({
    dbWriteOk: true,
    calendarWriteOk: false,
    calendarErrorReason: 'OAuth expired',
    bookingMode: 'connected_calendar',
  })
  assert.equal(calFail.finalStatus, 'pending_reconciliation')
  assert.equal(calFail.requiresHuman, true)

  const manual = reconcileBookingOutcome({ dbWriteOk: true, calendarWriteOk: false, bookingMode: 'manual' })
  assert.equal(manual.finalStatus, 'pending_reconciliation')
  assert.equal(manual.requiresHuman, true)
})

// ---------------------------------------------------------------------------
// Phase 5: End-to-End API Integration (Demo Mode)
// ---------------------------------------------------------------------------

test('Phase 5 API — POST /ai-agents/pipeline/run enforces policies end-to-end', async () => {
  const disqRes = await app.request(
    '/api/v1/ai-agents/pipeline/run',
    {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        pipelineType: 'lead',
        leadName: 'API Disqualified',
        serviceInquiry: 'Need $50k condo',
        budgetNumeric: 50_000,
        minimumBudget: 1_000_000,
        timelineDays: 30,
        latestMessage: 'Book me now',
      }),
    },
    demoEnv
  )
  assert.equal(disqRes.status, 201)
  const disqBody = (await disqRes.json()) as { data: { nextStep: string; booking?: unknown; scoring?: unknown; conversation?: unknown } }
  assert.equal(disqBody.data.nextStep, 'human_handover')
  assert.equal(disqBody.data.conversation, undefined)
  assert.equal(disqBody.data.booking, undefined)
  assert.ok(disqBody.data.scoring)

  const optOutRes = await app.request(
    '/api/v1/ai-agents/pipeline/run',
    {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        pipelineType: 'lead',
        leadName: 'API OptOut',
        serviceInquiry: 'Villa $2M',
        budgetNumeric: 2_000_000,
        minimumBudget: 1_000_000,
        optedOut: true,
      }),
    },
    demoEnv
  )
  assert.equal(optOutRes.status, 201)
  const optOutBody = (await optOutRes.json()) as { data: { nextStep: string } }
  assert.equal(optOutBody.data.nextStep, 'opt_out_stop')
})
