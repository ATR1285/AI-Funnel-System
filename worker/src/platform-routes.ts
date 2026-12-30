import { Hono } from 'hono'
import { z } from 'zod'
import { ingestWorkflowEvent } from './workflow-engine.ts'
import { campaignJobCounts, queueCampaign } from './campaign-dispatch.ts'
import { memoryEmailSuppressions } from './email-channel.ts'
import { scheduleAction, type ScheduledActionRecord } from './scheduler.ts'
import {
  campaignCreateSchema,
  followUpTaskCreateSchema,
  followUpTaskOutcomeSchema,
  visitorEventSchema,
} from '../../packages/contracts/src/index.ts'
import {
  AgentPolicyError,
  executeAgent,
  getAgentRegistry,
  runLeadPipelineGraph,
  runOnboardingPipelineGraph,
  runRecoveryPipelineGraph,
  type AgentExecutionRecord,
  type AgentName,
  type LeadPipelineInput,
  type OnboardingPipelineInput,
  type RecoveryPipelineInput,
} from '../../packages/ai-agents/src/index.ts'
import type { AIProviderEnv, ThinkingEffort } from '../../packages/ai-core/src/index.ts'
import {
  AUTOMATION_REGISTRY,
  evaluateAutomationPolicy,
} from '../../packages/automations/src/index.ts'
import { maybeCreateAIProvider } from './ai-provider.ts'
import { resolveApprovedBusinessDnaSnapshot, type MemoryDnaVersionRecord } from './dna-snapshot.ts'
import { persistQualificationEvaluation, type MemoryQualificationRecord } from './qualification-store.ts'
import { getRequestId, logEvent } from './logger.ts'
import { configured, supabaseRequest, supabaseServiceRequest, type SupabaseEnv } from './supabase.ts'

export type PlatformRouteDeps<TEnv extends SupabaseEnv> = {
  localEnv: (env?: TEnv) => TEnv & AIProviderEnv
  requireActor: (c: any, permission?: string, moduleCode?: string) => Promise<{ userId: string; workspaceId: string; role: string; accessToken: string; isPlatformAdmin: boolean }>
  requireAdmin: (c: any) => Promise<{ userId: string; accessToken: string }>
  errorResponse: (c: any, error: unknown) => Response
  demoWorkspace: string
  memoryLeads: Array<Record<string, any> & { id: string }>
  memoryScheduledActions?: ScheduledActionRecord[]
  memoryConversations: Array<Record<string, any>>
  memoryAppointments: Array<Record<string, any>>
  memoryBusinessDna: Record<string, any>
  memoryBusinessDnaVersions: Record<string, MemoryDnaVersionRecord[]>
  memoryKnowledgeDocs: Array<{ workspace_id: string; title: string; content: string; approved: boolean }>
  memoryQualificationEvaluations: MemoryQualificationRecord[]
  recordNotification?: (env: TEnv, workspaceId: string, type: string, title: string, body: string) => Promise<void>
}

export type CampaignItem = {
  id: string
  workspace_id: string
  name: string
  objective: string
  direction: 'inbound' | 'outbound'
  channel: string
  funnel_id?: string
  message_template: string
  audience_filter?: Record<string, unknown>
  ai_instructions: string
  client_approved: boolean
  approved_at?: string | null
  status: 'draft' | 'active' | 'paused' | 'stopped'
  created_at: string
}

export function summarizeAgentInput(input: unknown): Record<string, unknown> {
  const value = input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : {}
  const inputKeys = Object.keys(value).filter(key => /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)).slice(0, 40)
  const summary: Record<string, unknown> = { inputKeys }
  for (const key of ['channel', 'direction'] as const) {
    if (typeof value[key] === 'string' && value[key].length <= 40) summary[key] = value[key]
  }
  summary.hasLeadId = typeof value.leadId === 'string' && value.leadId.length > 0
  summary.hasConversationId = typeof value.conversationId === 'string' && value.conversationId.length > 0
  summary.historyCount = Array.isArray(value.history) ? Math.min(value.history.length, 1000) : 0
  return summary
}

export type FollowUpTaskItem = {
  id: string
  workspace_id: string
  lead_id: string
  appointment_id?: string
  assigned_agent_id?: string
  task_type: 'handover' | 'manual_booking_confirm' | 'callback' | 'follow_up'
  title: string
  description: string
  priority: 'low' | 'medium' | 'high' | 'urgent'
  due_at?: string
  status: 'open' | 'in_progress' | 'completed' | 'cancelled'
  outcome?: string
  outcome_notes?: string
  created_at: string
}

export type VisitorSessionItem = {
  id: string
  workspace_id: string
  session_key: string
  utm_source?: string
  utm_medium?: string
  utm_campaign?: string
  landing_url?: string
  consent_granted: boolean
  linked_lead_id?: string | null
  events: Array<{ event_type: string; page_url?: string; created_at: string }>
  created_at: string
}

export const memorySuppressions: Array<{ workspace_id: string; channel: string; contact_identifier: string; reason: string; suppressed_at: string }> = []

export function createPlatformRoutes<TEnv extends SupabaseEnv>(deps: PlatformRouteDeps<TEnv>) {
  const router = new Hono<{ Bindings: TEnv }>()

  const memoryAgentExecutions: AgentExecutionRecord[] = []
  const campaignJobs = deps.memoryScheduledActions ?? []
  const memoryCampaigns: CampaignItem[] = [
    {
      id: 'camp-inbound-wa',
      workspace_id: deps.demoWorkspace,
      name: 'WhatsApp VIP Inbound Concierge',
      objective: 'Qualify inbound property enquiries within 60 seconds',
      direction: 'inbound',
      channel: 'whatsapp',
      message_template: 'Welcome! Share your target budget and timeline so we can assist.',
      ai_instructions: 'Qualify strictly using approved Business DNA.',
      client_approved: true,
      approved_at: new Date(Date.now() - 86400000 * 5).toISOString(),
      status: 'active',
      created_at: new Date(Date.now() - 86400000 * 5).toISOString(),
    },
    {
      id: 'camp-outbound-reactivation',
      workspace_id: deps.demoWorkspace,
      name: 'Q4 Inactive High-Intent Reactivation',
      objective: 'Re-engage dormant qualified leads from the last 60 days',
      direction: 'outbound',
      channel: 'whatsapp',
      message_template: 'Hi {{name}}, we have an update matching your earlier enquiry. Would you like to review available slots?',
      ai_instructions: 'Stop immediately on opt-out or reply.',
      client_approved: false,
      status: 'draft',
      created_at: new Date(Date.now() - 86400000 * 2).toISOString(),
    },
  ]
  const memoryTasks: FollowUpTaskItem[] = [
    {
      id: 'task-demo-1',
      workspace_id: deps.demoWorkspace,
      lead_id: 'lead-re-3',
      appointment_id: 'apt-3',
      assigned_agent_id: 'agent-3',
      task_type: 'callback',
      title: 'Follow up with David Sterling after Friday no-show',
      description: 'AI sent WhatsApp reschedule prompt; confirm Saturday morning availability.',
      priority: 'high',
      due_at: new Date(Date.now() + 3600000 * 4).toISOString(),
      status: 'open',
      created_at: new Date(Date.now() - 3600000 * 3).toISOString(),
    },
  ]
  const memoryVisitorSessions: VisitorSessionItem[] = []

  // ----------------------------------------------------------------------------
  // 1. Independent AI Agents Engine Registry, Execution & Observability
  // ----------------------------------------------------------------------------
  router.get('/ai-agents/registry', async (c) => {
    try {
      await deps.requireActor(c, 'workspace.read')
      return c.json({ data: getAgentRegistry() })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.get('/ai-agents/executions', async (c) => {
    const env = deps.localEnv(c.env)
    try {
      const actor = await deps.requireActor(c, 'workspace.read')
      if (configured(env)) {
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(
          env,
          actor.accessToken,
          `/rest/v1/ai_agent_executions?select=*&workspace_id=eq.${actor.workspaceId}&order=created_at.desc&limit=50`
        )
        return c.json({ data: rows })
      }
      return c.json({ data: memoryAgentExecutions.filter(e => e.workspaceId === actor.workspaceId) })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  async function buildActorAgentContext(
    env: TEnv & AIProviderEnv,
    actor: { userId: string; workspaceId: string; accessToken: string },
    model?: string,
    thinkingEffort?: ThinkingEffort,
    requestId?: string
  ) {
    let knowledgeSnippets = deps.memoryKnowledgeDocs
      .filter(d => d.workspace_id === actor.workspaceId && d.approved)
      .map(d => ({ title: d.title, content: d.content }))

    if (configured(env)) {
      knowledgeSnippets = await supabaseRequest<Array<{ title: string; content: string }>>(
        env,
        actor.accessToken,
        `/rest/v1/knowledge_documents?select=title,content&workspace_id=eq.${actor.workspaceId}&approved=eq.true&limit=20`
      ).catch((err) => {
        logEvent('warn', 'knowledge_snippets_fetch_failed', {
          requestId,
          workspaceId: actor.workspaceId,
          error: err,
        })
        return []
      })
    }

    const dnaResolution = await resolveApprovedBusinessDnaSnapshot({
      env,
      accessToken: actor.accessToken,
      workspaceId: actor.workspaceId,
      memoryBusinessDna: deps.memoryBusinessDna,
      memoryBusinessDnaVersions: deps.memoryBusinessDnaVersions,
    })

    const provider = maybeCreateAIProvider(env)
    return {
      workspaceId: actor.workspaceId,
      actorUserId: actor.userId,
      model: model || 'gpt-4o-mini',
      provider,
      businessDna: dnaResolution.ok ? dnaResolution.dna : undefined,
      dnaApproved: dnaResolution.ok,
      dnaVersion: dnaResolution.ok ? dnaResolution.version : null,
      dnaWorkspaceId: actor.workspaceId,
      dnaStatus: dnaResolution.ok ? 'approved' : dnaResolution.status,
      knowledgeSnippets,
      thinkingEffort,
    }
  }

  async function loadScopedConversationHistory(
    env: TEnv & AIProviderEnv,
    actor: { workspaceId: string; accessToken: string },
    leadId: string,
    requestedConversationId?: string,
  ): Promise<{ conversationId: string; history: Array<{ sender_type: string; content: string }> } | null> {
    const conversationFilter = requestedConversationId
      ? `id=eq.${encodeURIComponent(requestedConversationId)}&`
      : ''
    const orderLimit = requestedConversationId ? '&limit=1' : '&order=updated_at.desc&limit=1'
    const conversations = await supabaseRequest<Array<{
      id: string
      lead_id: string
      workspace_id: string
    }>>(
      env,
      actor.accessToken,
      `/rest/v1/conversations?select=id,lead_id,workspace_id&${conversationFilter}lead_id=eq.${encodeURIComponent(leadId)}&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}${orderLimit}`,
    )
    const conversation = conversations[0]
    if (
      !conversation ||
      conversation.id !== (requestedConversationId ?? conversation.id) ||
      conversation.lead_id !== leadId ||
      conversation.workspace_id !== actor.workspaceId
    ) {
      return null
    }

    const rows = await supabaseRequest<Array<{ sender_type: string; content: string }>>(
      env,
      actor.accessToken,
      `/rest/v1/conversation_messages?select=sender_type,content&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&conversation_id=eq.${encodeURIComponent(conversation.id)}&order=created_at.desc&limit=20`,
    )
    return {
      conversationId: conversation.id,
      history: rows.reverse(),
    }
  }

  const persistPipelineExecution = async (params: {
    env: TEnv & AIProviderEnv
    actor: { workspaceId: string; accessToken: string }
    requestId: string
    pipelineType: 'lead' | 'onboarding' | 'recovery'
    model: string
    leadId?: string
    conversationId?: string
    startedAtMs: number
    status: 'completed' | 'failed' | 'handover' | 'blocked'
    outcome: string
    nextStep?: string
    inputTokens: number
    outputTokens: number
    validationStatus: 'validated' | 'failed' | 'fallback'
    errorCode?: string | null
    errorMessage?: string | null
    channel?: string
    traceNodes?: string[]
  }): Promise<string> => {
    const executionId = crypto.randomUUID()
    const completedAtMs = Date.now()
    const startedAt = new Date(params.startedAtMs).toISOString()
    const completedAt = new Date(completedAtMs).toISOString()
    const latencyMs = Math.max(1, completedAtMs - params.startedAtMs)
    const totalTokens = params.inputTokens + params.outputTokens
    const agentName = `pipeline:${params.pipelineType}`
    const outputPayload = {
      execution_id: executionId,
      execution_type: 'pipeline',
      pipeline_id: params.pipelineType,
      status: params.status,
      outcome: params.outcome,
      next_step: params.nextStep ?? params.outcome,
      error_code: params.errorCode ?? null,
      started_at: startedAt,
      completed_at: completedAt,
      total_tokens: totalTokens,
      trace_nodes: params.traceNodes ?? [],
    }
    const inputSummary = {
      pipeline_type: params.pipelineType,
      channel: params.channel ?? null,
    }

    if (configured(params.env)) {
      await supabaseRequest(params.env, params.actor.accessToken, '/rest/v1/ai_agent_executions', {
        method: 'POST',
        body: JSON.stringify({
          id: executionId,
          workspace_id: params.actor.workspaceId,
          agent_name: agentName,
          agent_version: '1.0.0',
          prompt_version: 'pipeline-v1',
          model: params.model,
          lead_id: params.leadId ?? null,
          conversation_id: params.conversationId ?? null,
          input_summary: inputSummary,
          output_payload: outputPayload,
          confidence: null,
          input_tokens: params.inputTokens,
          output_tokens: params.outputTokens,
          latency_ms: latencyMs,
          validation_status: params.validationStatus,
          error_message: params.errorMessage ?? null,
        }),
      }).catch((err) => {
        logEvent('warn', 'pipeline_execution_log_failed', {
          requestId: params.requestId,
          workspaceId: params.actor.workspaceId,
          pipelineType: params.pipelineType,
          error: err,
        })
      })
    } else {
      memoryAgentExecutions.unshift({
        id: executionId,
        threadId: `${params.actor.workspaceId}:${params.leadId ?? params.conversationId ?? agentName}`,
        workspaceId: params.actor.workspaceId,
        agentName: agentName as AgentName,
        agentVersion: '1.0.0',
        promptVersion: 'pipeline-v1',
        model: params.model,
        dnaVersion: null,
        leadId: params.leadId,
        conversationId: params.conversationId,
        output: outputPayload as any,
        confidence: 0,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        latencyMs,
        validationStatus: params.validationStatus,
        executionMode: totalTokens > 0 ? 'live_ai' : 'deterministic_fallback',
        orchestrationEngine: 'langgraph',
        graphTrace: (params.traceNodes ?? []).map((node) => ({ node, status: 'completed' as const, detail: params.outcome })),
        toolsUsed: [],
        createdAt: completedAt,
      })
    }
    return executionId
  }

  router.post('/ai-agents/pipeline/run', async (c) => {
    const env = deps.localEnv(c.env)
    const startedAtMs = Date.now()
    const requestId = getRequestId(c)
    let trackedActor: { workspaceId: string; accessToken: string } | null = null
    let trackedPipelineType: 'lead' | 'onboarding' | 'recovery' = 'lead'
    let trackedModel = 'gpt-4o-mini'
    let trackedLeadId: string | undefined
    let trackedConversationId: string | undefined
    let trackedChannel: string | undefined

    try {
      const actor = await deps.requireActor(c, 'leads.manage')
      trackedActor = actor
      const body = await c.req.json().catch(() => ({})) as Partial<LeadPipelineInput> &
        Partial<OnboardingPipelineInput> &
        Partial<RecoveryPipelineInput> & {
          pipelineType?: 'lead' | 'onboarding' | 'recovery'
          model?: string
          thinkingEffort?: ThinkingEffort
          workspaceId?: string
          workspace_id?: string
          idempotencyKey?: string
          appointmentId?: string
        }
      trackedPipelineType = body.pipelineType === 'onboarding' || body.pipelineType === 'recovery' ? body.pipelineType : 'lead'
      trackedModel = body.model || 'gpt-4o-mini'
      trackedLeadId = body.leadId
      trackedConversationId = body.conversationId
      trackedChannel = body.channel
      const requestedWorkspaceId = body.workspaceId ?? body.workspace_id
      if (requestedWorkspaceId && requestedWorkspaceId !== actor.workspaceId) {
        throw new AgentPolicyError(
          'Cross-workspace execution context override is forbidden.',
          'DNA_WORKSPACE_MISMATCH',
          403
        )
      }
      const ctx = await buildActorAgentContext(env, actor, body.model, body.thinkingEffort, requestId)

      if (body.pipelineType === 'onboarding') {
        const result = await runOnboardingPipelineGraph(ctx, {
          businessName: body.businessName || 'Workspace Business',
          industry: body.industry,
          websiteUrl: body.websiteUrl,
          websiteText: body.websiteText,
          documentTexts: body.documentTexts,
          funnelObjective: body.funnelObjective,
          funnelDirection: body.funnelDirection,
          funnelChannel: body.funnelChannel,
        })
        const executionId = await persistPipelineExecution({
          env,
          actor,
          requestId,
          pipelineType: 'onboarding',
          model: ctx.model,
          startedAtMs,
          status: 'completed',
          outcome: result.requiresClientApproval ? 'requires_client_approval' : 'completed',
          nextStep: result.requiresClientApproval ? 'requires_client_approval' : 'completed',
          inputTokens: result.totalInputTokens ?? 0,
          outputTokens: result.totalOutputTokens ?? 0,
          validationStatus: result.validationStatus,
          traceNodes: result.trace?.map((t) => t.node),
        })
        return c.json({ data: { ...result, executionId } }, 201)
      }

      if (body.pipelineType === 'recovery') {
        const recoveryChannel = body.channel === 'email' ? 'email' : 'whatsapp'
        if (!body.appointmentId) {
          return c.json({ error: { code: 'APPOINTMENT_REQUIRED', message: 'Recovery requires a workspace appointment record.' } }, 422)
        }
        let recoveryAppointment: Record<string, any> | undefined
        if (!configured(env)) {
          recoveryAppointment = deps.memoryAppointments.find(
            (appointment) => appointment.id === body.appointmentId && appointment.workspace_id === actor.workspaceId
          )
        } else {
          const rows = await supabaseRequest<Array<Record<string, any>>>(
            env, actor.accessToken,
            `/rest/v1/appointments?select=id,lead_id,title,status,no_show_at,scheduled_at&id=eq.${encodeURIComponent(body.appointmentId)}&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&limit=1`
          )
          recoveryAppointment = rows[0]
        }
        if (!recoveryAppointment) {
          return c.json({ error: { code: 'APPOINTMENT_NOT_FOUND', message: 'Appointment not found in this workspace.' } }, 404)
        }
        if (String(recoveryAppointment.status ?? '').toUpperCase() !== 'NO_SHOW') {
          return c.json({ error: { code: 'NO_SHOW_NOT_VERIFIED', message: 'Recovery is only available for an appointment recorded as no-show.' } }, 409)
        }
        if (body.leadId && body.leadId !== recoveryAppointment.lead_id) {
          return c.json({ error: { code: 'APPOINTMENT_LEAD_MISMATCH', message: 'Appointment does not belong to the requested lead.' } }, 403)
        }
        const recoveryLeadId = String(recoveryAppointment.lead_id ?? '')
        let recoveryLead: Record<string, any> | undefined
        if (!configured(env)) {
          recoveryLead = deps.memoryLeads.find(
            (lead) => lead.id === recoveryLeadId && lead.workspace_id === actor.workspaceId
          )
        } else {
          const rows = await supabaseRequest<Array<Record<string, any>>>(
            env, actor.accessToken,
            `/rest/v1/leads?select=id,name,email_normalized,phone_normalized,whatsapp_number,opt_out,communication_preferences&id=eq.${encodeURIComponent(recoveryLeadId)}&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&limit=1`
          )
          recoveryLead = rows[0]
        }
        if (!recoveryLead) {
          return c.json({ error: { code: 'LEAD_NOT_FOUND', message: 'Appointment lead not found in this workspace.' } }, 404)
        }
        const recoveryPrefs = (recoveryLead.communication_preferences ?? {}) as Record<string, unknown>
        const recoveryOptedOut = recoveryLead.opt_out === true || recoveryPrefs.opted_out === true
        const contactIdentifier = recoveryChannel === 'email'
          ? String(recoveryLead.email_normalized ?? '').toLowerCase()
          : String(recoveryLead.whatsapp_number ?? recoveryLead.phone_normalized ?? '').toLowerCase()
        const recoveryConsent = Boolean(contactIdentifier) && (recoveryChannel === 'email'
          ? recoveryPrefs.email_consent === true
          : recoveryPrefs.whatsapp_consent === true)
        let recoverySuppressed = false
        if (contactIdentifier) {
          if (!configured(env)) {
            recoverySuppressed = memorySuppressions.some((row) =>
              row.workspace_id === actor.workspaceId &&
              (row.channel === recoveryChannel || row.channel === 'all') &&
              row.contact_identifier.toLowerCase() === contactIdentifier
            ) || (recoveryChannel === 'email' && memoryEmailSuppressions.some(
              (row) => row.email_normalized.toLowerCase() === contactIdentifier
            ))
          } else {
            const rows = await supabaseRequest<Array<{ contact_identifier: string }>>(
              env, actor.accessToken,
              `/rest/v1/suppression_list?select=contact_identifier&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&channel=in.(${recoveryChannel},all)&contact_identifier=eq.${encodeURIComponent(contactIdentifier)}&limit=1`
            )
            recoverySuppressed = rows.length > 0
            if (recoveryChannel === 'email') {
              const emailRows = await supabaseRequest<Array<{ email_normalized: string }>>(
                env, actor.accessToken,
                `/rest/v1/email_suppressions?select=email_normalized&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&email_normalized=eq.${encodeURIComponent(contactIdentifier)}&limit=1`
              )
              recoverySuppressed ||= emailRows.length > 0
            }
          }
        }
        const result = await runRecoveryPipelineGraph(ctx, {
          leadId: recoveryLeadId,
          leadName: String(recoveryLead.name ?? body.leadName ?? 'Prospect'),
          appointmentTitle: String(recoveryAppointment.title ?? body.appointmentTitle ?? 'Appointment'),
          missedAt: String(recoveryAppointment.no_show_at ?? recoveryAppointment.scheduled_at ?? new Date().toISOString()),
          verifiedNoShow: true,
          optedOut: recoveryOptedOut,
          suppressed: recoverySuppressed,
          channelConsent: recoveryConsent,
          hasConfirmedAppointment: !configured(env)
            ? deps.memoryAppointments.some(
                (appointment) =>
                  appointment.workspace_id === actor.workspaceId &&
                  appointment.lead_id === recoveryLeadId &&
                  appointment.id !== recoveryAppointment.id &&
                  ['CONFIRMED', 'SCHEDULED', 'RESCHEDULED'].includes(String(appointment.status ?? '').toUpperCase())
              )
            : (await supabaseRequest<Array<{ id: string }>>(
                env,
                actor.accessToken,
                `/rest/v1/appointments?select=id&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&lead_id=eq.${encodeURIComponent(recoveryLeadId)}&id=neq.${encodeURIComponent(String(recoveryAppointment.id))}&status=in.(confirmed,scheduled,rescheduled,CONFIRMED,SCHEDULED,RESCHEDULED)&limit=1`
              )).length > 0,
          attemptNumber: body.attemptNumber,
          channel: recoveryChannel,
          messagesSentLast24h: body.messagesSentLast24h,
          maxMessagesPer24h: body.maxMessagesPer24h,
          currentHourUtc: body.currentHourUtc,
          quietHoursStartUtc: body.quietHoursStartUtc,
          quietHoursEndUtc: body.quietHoursEndUtc,
          ignoreQuietHours: body.ignoreQuietHours,
          workspaceAutomationEnabled: body.workspaceAutomationEnabled,
        })
        const executionId = await persistPipelineExecution({
          env,
          actor,
          requestId,
          pipelineType: 'recovery',
          model: ctx.model,
          leadId: body.leadId,
          startedAtMs,
          status: result.eligibleForOutreach ? 'completed' : 'blocked',
          outcome: result.followUpEligibility && !result.followUpEligibility.allowed
            ? result.followUpEligibility.reasonCode
            : (result.noShowRecovery?.recovery_status ?? 'completed'),
          nextStep: result.followUpEligibility && !result.followUpEligibility.allowed
            ? result.followUpEligibility.reasonCode
            : (result.noShowRecovery?.recovery_status ?? 'completed'),
          inputTokens: result.totalInputTokens ?? 0,
          outputTokens: result.totalOutputTokens ?? 0,
          validationStatus: result.validationStatus,
          channel: body.channel === 'email' ? 'email' : 'whatsapp',
          traceNodes: result.trace?.map((t) => t.node),
        })
        return c.json({ data: { ...result, executionId } }, 201)
      }

      let resolvedLeadRecord: Record<string, any> | undefined
      if (body.leadId) {
        if (!configured(env)) {
          resolvedLeadRecord = deps.memoryLeads.find(l => l.id === body.leadId && l.workspace_id === actor.workspaceId)
          if (!resolvedLeadRecord) {
            return c.json({ error: { code: 'LEAD_NOT_FOUND', message: 'Lead not found in this workspace.' } }, 404)
          }
        } else {
          const rows = await supabaseRequest<Array<Record<string, any>>>(
            env,
            actor.accessToken,
            `/rest/v1/leads?select=id,name,email_normalized,phone_normalized,company,source,status,opt_out,stage,communication_preferences&id=eq.${encodeURIComponent(body.leadId)}&workspace_id=eq.${actor.workspaceId}&limit=1`
          )
          if (!rows[0]) {
            return c.json({ error: { code: 'LEAD_NOT_FOUND', message: 'Lead not found in this workspace.' } }, 404)
          }
          resolvedLeadRecord = rows[0]
        }
      }

      const prefs = (resolvedLeadRecord?.communication_preferences ?? {}) as Record<string, unknown>
      const resolvedChannel = body.channel === 'email' || body.channel === 'whatsapp' || body.channel === 'web_form' || body.channel === 'web_chat' || body.channel === 'instagram' || body.channel === 'messenger'
        ? body.channel
        : 'whatsapp'
      // Authoritative DB state always wins over permissive caller claims;
      // restrictive caller flags (optedOut: true / suppressed: true) still fail closed.
      const resolvedOptedOut = resolvedLeadRecord
        ? resolvedLeadRecord.opt_out === true || prefs.opted_out === true || body.optedOut === true
        : Boolean(body.optedOut)
      const resolvedChannelConsent = resolvedLeadRecord
        ? resolvedChannel === 'email'
          ? prefs.email_consent === true
          : resolvedChannel === 'whatsapp'
            ? prefs.whatsapp_consent === true
            : body.channelConsent
        : body.channelConsent
      let resolvedSuppressed = Boolean(body.suppressed)
      if (resolvedLeadRecord && (resolvedChannel === 'email' || resolvedChannel === 'whatsapp')) {
        const leadContactId = resolvedChannel === 'email'
          ? String(resolvedLeadRecord.email_normalized ?? '').toLowerCase()
          : String(resolvedLeadRecord.whatsapp_number ?? resolvedLeadRecord.phone_normalized ?? '').toLowerCase()
        if (leadContactId) {
          if (!configured(env)) {
            resolvedSuppressed ||= memorySuppressions.some((row) =>
              row.workspace_id === actor.workspaceId &&
              (row.channel === resolvedChannel || row.channel === 'all') &&
              row.contact_identifier.toLowerCase() === leadContactId
            ) || (resolvedChannel === 'email' && memoryEmailSuppressions.some(
              (row) => row.email_normalized.toLowerCase() === leadContactId
            ))
          } else {
            const supRows = await supabaseRequest<Array<{ contact_identifier: string }>>(
              env,
              actor.accessToken,
              `/rest/v1/suppression_list?select=contact_identifier&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&channel=in.(${resolvedChannel},all)&contact_identifier=eq.${encodeURIComponent(leadContactId)}&limit=1`
            )
            resolvedSuppressed ||= supRows.length > 0
            if (resolvedChannel === 'email') {
              const emailRows = await supabaseRequest<Array<{ email_normalized: string }>>(
                env,
                actor.accessToken,
                `/rest/v1/email_suppressions?select=email_normalized&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&email_normalized=eq.${encodeURIComponent(leadContactId)}&limit=1`
              )
              resolvedSuppressed ||= emailRows.length > 0
            }
          }
        }
      }

      // Production conversation context is always server-loaded. Caller history
      // is ignored; demo mode intentionally uses an empty server-controlled history.
      let resolvedHistory: Array<{ sender_type: string; content: string }> = []
      const conversationContextRequested = body.latestMessage !== undefined ||
        body.conversationId !== undefined ||
        body.conversationHistory !== undefined
      if (configured(env) && conversationContextRequested) {
        if (!body.leadId) {
          return c.json({ error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' } }, 404)
        }
        try {
          const persisted = await loadScopedConversationHistory(env, actor, body.leadId, body.conversationId)
          if (!persisted) {
            return c.json({ error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' } }, 404)
          }
          trackedConversationId = persisted.conversationId
          resolvedHistory = persisted.history
        } catch (error) {
          logEvent('error', 'conversation_history_load_failed', {
            requestId,
            workspaceId: actor.workspaceId,
            leadId: body.leadId,
            conversationId: body.conversationId,
            error,
          })
          return c.json({
            error: {
              code: 'CONVERSATION_HISTORY_UNAVAILABLE',
              message: 'Conversation history could not be loaded. No agent was run.',
              requestId,
            },
          }, 503)
        }
      }

      // Authoritative live-mode safety gate lookups so callers cannot bypass
      // confirmed-appointment, frequency-cap, or quiet-hours protections.
      let resolvedHasConfirmedAppointment = Boolean(body.hasConfirmedAppointment)
      let resolvedMessagesSentLast24h = body.messagesSentLast24h
      if (configured(env) && resolvedLeadRecord && body.leadId) {
        const sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        const [activeApts, recentNotifs] = await Promise.all([
          supabaseRequest<Array<{ id: string }>>(
            env,
            actor.accessToken,
            `/rest/v1/appointments?select=id&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&lead_id=eq.${encodeURIComponent(body.leadId)}&status=in.(confirmed,scheduled,rescheduled,CONFIRMED,SCHEDULED,RESCHEDULED)&limit=1`
          ),
          supabaseRequest<Array<{ id: string }>>(
            env,
            actor.accessToken,
            `/rest/v1/notifications?select=id&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&lead_id=eq.${encodeURIComponent(body.leadId)}&created_at=gte.${encodeURIComponent(sinceIso)}&limit=50`
          ),
        ])
        resolvedHasConfirmedAppointment = activeApts.length > 0
        resolvedMessagesSentLast24h = recentNotifs.length
      }

      const storedBudgetNumeric =
        typeof resolvedLeadRecord?.budget_numeric === 'number' && resolvedLeadRecord.budget_numeric > 0
          ? resolvedLeadRecord.budget_numeric
          : typeof prefs.budget_numeric === 'number' && prefs.budget_numeric > 0
            ? prefs.budget_numeric
            : undefined
      const storedTimelineDays =
        typeof resolvedLeadRecord?.timeline_days === 'number' && resolvedLeadRecord.timeline_days > 0
          ? resolvedLeadRecord.timeline_days
          : typeof prefs.timeline_days === 'number' && prefs.timeline_days > 0
            ? prefs.timeline_days
            : undefined

      const result = await runLeadPipelineGraph(ctx, {
        leadId: body.leadId,
        conversationId: trackedConversationId ?? body.conversationId,
        leadName: String(resolvedLeadRecord?.name || body.leadName || 'Prospect'),
        email: (typeof resolvedLeadRecord?.email === 'string' && resolvedLeadRecord.email) ? resolvedLeadRecord.email : (typeof resolvedLeadRecord?.email_normalized === 'string' && resolvedLeadRecord.email_normalized) ? resolvedLeadRecord.email_normalized : body.email,
        phone: (typeof resolvedLeadRecord?.phone === 'string' && resolvedLeadRecord.phone) ? resolvedLeadRecord.phone : (typeof resolvedLeadRecord?.phone_normalized === 'string' && resolvedLeadRecord.phone_normalized) ? resolvedLeadRecord.phone_normalized : body.phone,
        serviceInquiry: String(resolvedLeadRecord?.service || prefs.service || body.serviceInquiry || resolvedLeadRecord?.company || ''),
        budgetText: (typeof resolvedLeadRecord?.budget === 'string' && resolvedLeadRecord.budget) ? resolvedLeadRecord.budget : (typeof prefs.budget === 'string' && prefs.budget) ? prefs.budget : body.budgetText,
        budgetNumeric: storedBudgetNumeric ?? body.budgetNumeric,
        minimumBudget: ctx.businessDna?.services_and_products.minimum_budget ?? body.minimumBudget,
        location: (typeof resolvedLeadRecord?.location === 'string' && resolvedLeadRecord.location) ? resolvedLeadRecord.location : (typeof prefs.location === 'string' && prefs.location) ? prefs.location : body.location,
        timelineText: (typeof resolvedLeadRecord?.timeline === 'string' && resolvedLeadRecord.timeline) ? resolvedLeadRecord.timeline : (typeof prefs.timeline === 'string' && prefs.timeline) ? prefs.timeline : body.timelineText,
        timelineDays: storedTimelineDays ?? body.timelineDays,
        financingStatus: (typeof resolvedLeadRecord?.financing_status === 'string' && resolvedLeadRecord.financing_status) ? resolvedLeadRecord.financing_status : (typeof prefs.financing_status === 'string' && prefs.financing_status) ? prefs.financing_status : body.financingStatus,
        answers: body.answers,
        latestMessage: body.latestMessage,
        conversationHistory: resolvedHistory,
        channel: resolvedChannel,
        bookingMode: body.bookingMode,
        bookingConfigValid: body.bookingConfigValid,
        bookingValidationStatus: body.bookingValidationStatus,
        availableSlots: body.availableSlots,
        requestedSlot: body.requestedSlot,
        timezone: body.timezone,
        optedOut: resolvedOptedOut,
        suppressed: resolvedSuppressed,
        channelConsent: resolvedChannelConsent,
        hasConfirmedAppointment: resolvedHasConfirmedAppointment,
        leadLifecycleStage: (typeof resolvedLeadRecord?.stage === 'string' && resolvedLeadRecord.stage) ? resolvedLeadRecord.stage : body.leadLifecycleStage,
        autoBookThreshold: body.autoBookThreshold,
        messagesExchanged: configured(env) ? resolvedHistory.length : (body.messagesExchanged ?? resolvedHistory.length),
        messagesSentLast24h: resolvedMessagesSentLast24h,
        maxMessagesPer24h: configured(env) ? undefined : body.maxMessagesPer24h,
        currentHourUtc: configured(env) ? new Date().getUTCHours() : body.currentHourUtc,
        quietHoursStartUtc: configured(env) ? undefined : body.quietHoursStartUtc,
        quietHoursEndUtc: configured(env) ? undefined : body.quietHoursEndUtc,
        ignoreQuietHours: configured(env) ? false : body.ignoreQuietHours,
        workspaceAutomationEnabled: configured(env) ? undefined : body.workspaceAutomationEnabled,
        attemptsSoFar: body.attemptsSoFar,
        hoursSinceLastActivity: body.hoursSinceLastActivity,
        rules: body.rules,
      })

      if (body.leadId && result.dnaEvaluation) {
        const stored = await persistQualificationEvaluation({
          env,
          accessToken: actor.accessToken,
          workspaceId: actor.workspaceId,
          leadId: body.leadId,
          evaluation: result.dnaEvaluation,
          dnaApproved: ctx.dnaApproved,
          idempotencyKey: body.idempotencyKey,
          memoryQualificationEvaluations: deps.memoryQualificationEvaluations,
          memoryLeads: deps.memoryLeads,
        })
        result.evaluationId = stored.id
      }

      const execStatus: 'completed' | 'failed' | 'handover' | 'blocked' =
        result.nextStep === 'human_handover'
          ? 'handover'
          : result.nextStep === 'opt_out_stop' || result.nextStep === 'disqualified_stop' || result.nextStep === 'follow_up_blocked'
            ? 'blocked'
            : 'completed'
      const executionId = await persistPipelineExecution({
        env,
        actor,
        requestId,
        pipelineType: 'lead',
        model: ctx.model,
        leadId: body.leadId,
        conversationId: trackedConversationId ?? body.conversationId,
        startedAtMs,
        status: execStatus,
        outcome: result.nextStep,
        nextStep: result.nextStep,
        inputTokens: result.totalInputTokens ?? 0,
        outputTokens: result.totalOutputTokens ?? 0,
        validationStatus: result.validationStatus,
        channel: resolvedChannel,
        traceNodes: result.trace?.map((t) => t.node),
      })

      if (
        body.leadId &&
        result.nextStep === 'follow_up' &&
        result.followUpEligibility?.allowed === true &&
        result.followUp?.should_send === true &&
        result.followUp.message_body?.trim()
      ) {
        const dispatchChannel = result.followUp.recommended_channel === 'email' ? 'email' : 'whatsapp'
        const delayMs = Math.max(0, result.followUp.delay_minutes ?? 0) * 60_000
        const runAt = new Date(Date.now() + delayMs).toISOString()
        // Never fall back to HTTP requestId, which changes on retries.
        const stableKey = body.idempotencyKey || `${dispatchChannel}-${new Date().toISOString().slice(0, 13)}`
        const idempotencyKey = `pipeline-followup:${body.leadId}:${stableKey}`
        const scheduled = await scheduleAction(
          env,
          {
            workspaceId: actor.workspaceId,
            executionId,
            actionType: dispatchChannel === 'email' ? 'email_dispatch' : 'whatsapp_dispatch',
            entityType: 'lead',
            entityId: body.leadId,
            runAt,
            idempotencyKey,
            payload: {
              lead_id: body.leadId,
              execution_id: executionId,
              evaluation_id: result.evaluationId ?? null,
              channel: dispatchChannel,
              subject: result.followUp.subject ?? 'Follow-up from Buildicy',
              body: result.followUp.message_body,
              source: 'lead_pipeline',
            },
          },
          deps.memoryScheduledActions
        )
        if (scheduled) {
          ;(result as typeof result & { queuedAction?: { id: string; execution_id: string; action_type: string; run_at: string; state: string; delivery_status: 'pending' } }).queuedAction = {
            id: scheduled.id,
            execution_id: executionId,
            action_type: scheduled.action_type,
            run_at: scheduled.run_at,
            state: scheduled.state,
            delivery_status: 'pending',
          }
        }
      }

      return c.json({ data: { ...result, executionId } }, 201)
    } catch (error) {
      if (trackedActor) {
        const errCode =
          error instanceof AgentPolicyError
            ? error.code
            : (error as { code?: string })?.code ?? 'PIPELINE_ERROR'
        const errMsg = error instanceof Error ? error.message.slice(0, 300) : 'Pipeline execution failed'
        await persistPipelineExecution({
          env,
          actor: trackedActor,
          requestId,
          pipelineType: trackedPipelineType,
          model: trackedModel,
          leadId: trackedLeadId,
          conversationId: trackedConversationId,
          startedAtMs,
          status: 'failed',
          outcome: 'failed',
          nextStep: 'failed',
          inputTokens: 0,
          outputTokens: 0,
          validationStatus: 'failed',
          errorCode: errCode,
          errorMessage: errMsg,
          channel: trackedChannel,
        }).catch(() => {})
      }
      return deps.errorResponse(c, error)
    }
  })

  router.post('/ai-agents/:agentName/run', async (c) => {
    const env = deps.localEnv(c.env)
    const agentName = c.req.param('agentName') as AgentName
    const validAgents = getAgentRegistry().map(a => a.name)
    if (!validAgents.includes(agentName)) {
      return c.json({ error: { code: 'UNKNOWN_AGENT', message: `Unknown agent: ${agentName}` } }, 404)
    }

    try {
      const actor = await deps.requireActor(c, 'leads.manage')
      const body = await c.req.json().catch(() => ({})) as { input?: Record<string, unknown>; leadId?: string; conversationId?: string; model?: string; thinkingEffort?: ThinkingEffort; workspaceId?: string; workspace_id?: string }
      const requestedWorkspaceId = body.workspaceId ?? body.workspace_id
      if (requestedWorkspaceId && requestedWorkspaceId !== actor.workspaceId) {
        throw new AgentPolicyError(
          'Cross-workspace execution context override is forbidden.',
          'DNA_WORKSPACE_MISMATCH',
          403
        )
      }
      let agentInput = body.input ?? {}
      let resolvedConversationId = body.conversationId
      let resolvedLeadId = body.leadId
      if (agentName === 'lead-qualification') {
        const outerLeadId = typeof body.leadId === 'string' ? body.leadId.trim() : undefined
        const inputLeadId = typeof agentInput.leadId === 'string' ? agentInput.leadId.trim() : undefined
        if (outerLeadId && inputLeadId && outerLeadId !== inputLeadId) {
          return c.json({ error: { code: 'LEAD_NOT_FOUND', message: 'Lead not found in this workspace.' } }, 404)
        }
        const qualificationLeadId = outerLeadId ?? inputLeadId
        if (qualificationLeadId) {
          let ownedLead: Record<string, any> | undefined
          if (!configured(env)) {
            ownedLead = deps.memoryLeads.find(item =>
              item.id === qualificationLeadId && item.workspace_id === actor.workspaceId
            )
          } else {
            const leadRows = await supabaseRequest<Array<Record<string, any>>>(
              env,
              actor.accessToken,
              `/rest/v1/leads?select=id,workspace_id&id=eq.${encodeURIComponent(qualificationLeadId)}&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&limit=1`
            )
            ownedLead = leadRows[0]
          }
          if (
            !ownedLead ||
            ownedLead.id !== qualificationLeadId ||
            ownedLead.workspace_id !== actor.workspaceId
          ) {
            return c.json({ error: { code: 'LEAD_NOT_FOUND', message: 'Lead not found in this workspace.' } }, 404)
          }
          resolvedLeadId = qualificationLeadId
          agentInput = { ...agentInput, leadId: qualificationLeadId }
        }
      }
      if (agentName === 'conversation-assistant') {
        if (!body.leadId) {
          return c.json({ error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' } }, 404)
        }
        if (!configured(env)) {
          const lead = deps.memoryLeads.find(item =>
            item.id === body.leadId && item.workspace_id === actor.workspaceId
          )
          const conversation = deps.memoryConversations.find(item =>
            item.workspace_id === actor.workspaceId &&
            item.lead_id === body.leadId &&
            (!body.conversationId || item.id === body.conversationId)
          )
          if (!lead || !conversation) {
            return c.json({ error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' } }, 404)
          }
          const preferences = (lead.communication_preferences ?? {}) as Record<string, unknown>
          // Demo history is server-controlled and intentionally empty.
          agentInput = {
            ...agentInput,
            history: [],
            optedOut: Boolean(
              (agentInput as Record<string, unknown>).optedOut ||
              lead.opt_out === true ||
              preferences.opted_out === true
            ),
          }
          resolvedConversationId = conversation.id
        } else {
          const leadRows = await supabaseRequest<Array<Record<string, unknown>>>(
            env,
            actor.accessToken,
            `/rest/v1/leads?select=id,opt_out,communication_preferences&id=eq.${encodeURIComponent(body.leadId)}&workspace_id=eq.${encodeURIComponent(actor.workspaceId)}&limit=1`
          )
          const lead = leadRows[0]
          if (!lead) {
            return c.json({ error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' } }, 404)
          }
          try {
            const persisted = await loadScopedConversationHistory(env, actor, body.leadId, body.conversationId)
            if (!persisted) {
              return c.json({ error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found.' } }, 404)
            }
            const preferences = (lead.communication_preferences ?? {}) as Record<string, unknown>
            agentInput = {
              ...agentInput,
              history: persisted.history,
              optedOut: Boolean(
                (agentInput as Record<string, unknown>).optedOut ||
                lead.opt_out === true ||
                preferences.opted_out === true
              ),
            }
            resolvedConversationId = persisted.conversationId
          } catch (error) {
            logEvent('error', 'conversation_history_load_failed', {
              requestId: getRequestId(c),
              workspaceId: actor.workspaceId,
              leadId: body.leadId,
              conversationId: body.conversationId,
              error,
            })
            return c.json({
              error: {
                code: 'CONVERSATION_HISTORY_UNAVAILABLE',
                message: 'Conversation history could not be loaded. No agent was run.',
                requestId: getRequestId(c),
              },
            }, 503)
          }
        }
      }
      const ctx = await buildActorAgentContext(env, actor, body.model, body.thinkingEffort, getRequestId(c))

      const execution = await executeAgent(
        agentName,
        ctx,
        agentInput as any,
        { leadId: resolvedLeadId, conversationId: resolvedConversationId }
      )

      if (configured(env)) {
        await supabaseRequest(env, actor.accessToken, '/rest/v1/ai_agent_executions', {
          method: 'POST',
          body: JSON.stringify({
            workspace_id: execution.workspaceId,
            agent_name: execution.agentName,
            agent_version: execution.agentVersion,
            prompt_version: execution.promptVersion,
            model: execution.model,
            lead_id: execution.leadId ?? resolvedLeadId ?? null,
            conversation_id: execution.conversationId ?? null,
            input_summary: summarizeAgentInput(body.input),
            output_payload: execution.output,
            confidence: execution.confidence,
            input_tokens: execution.inputTokens,
            output_tokens: execution.outputTokens,
            latency_ms: execution.latencyMs,
            validation_status: execution.validationStatus,
          }),
        }).catch((err) => {
          logEvent('warn', 'agent_execution_log_failed', {
            requestId: getRequestId(c),
            workspaceId: execution.workspaceId,
            agentName: execution.agentName,
            error: err,
          })
        })
      } else {
        memoryAgentExecutions.unshift(Object.assign(execution, { inputSummary: summarizeAgentInput(body.input) }))
      }

      return c.json({ data: execution }, 201)
    } catch (error) { return deps.errorResponse(c, error) }
  })

  // ----------------------------------------------------------------------------
  // 2. Automation Registry & Opt-Out Suppression
  // ----------------------------------------------------------------------------
  router.get('/automations/registry', async (c) => {
    try {
      await deps.requireActor(c, 'workflows.read')
      return c.json({ data: AUTOMATION_REGISTRY })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.post('/automations/policy-check', async (c) => {
    try {
      await deps.requireActor(c, 'workflows.read')
      const body = await c.req.json().catch(() => ({}))
      const decision = evaluateAutomationPolicy(body)
      return c.json({ data: decision })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.post('/automations/opt-out', async (c) => {
    const env = deps.localEnv(c.env)
    const parsed = z.object({
      channel: z.enum(['email', 'whatsapp', 'instagram', 'messenger', 'all']).default('all'),
      contact_identifier: z.string().min(2).max(200),
      reason: z.string().max(300).default('user_opted_out'),
    }).safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid opt-out payload.' } }, 422)

    try {
      const actor = await deps.requireActor(c, 'leads.manage')
      if (configured(env)) {
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, '/rest/v1/suppression_list?on_conflict=workspace_id,channel,contact_identifier', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
          body: JSON.stringify({
            workspace_id: actor.workspaceId,
            channel: parsed.data.channel,
            contact_identifier: parsed.data.contact_identifier.toLowerCase(),
            reason: parsed.data.reason,
          }),
        })
        return c.json({ data: rows[0] }, 201)
      }
      const record = {
        workspace_id: actor.workspaceId,
        channel: parsed.data.channel,
        contact_identifier: parsed.data.contact_identifier.toLowerCase(),
        reason: parsed.data.reason,
        suppressed_at: new Date().toISOString(),
      }
      memorySuppressions.push(record)
      return c.json({ data: record }, 201)
    } catch (error) { return deps.errorResponse(c, error) }
  })

  // ----------------------------------------------------------------------------
  // 3. Inbound & Outbound Campaigns (Mandatory Approval for Outbound)
  // ----------------------------------------------------------------------------
  router.get('/campaigns', async (c) => {
    const env = deps.localEnv(c.env)
    try {
      const actor = await deps.requireActor(c, 'workflows.read', 'ai_funnel')
      if (configured(env)) {
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, `/rest/v1/campaigns?select=*&workspace_id=eq.${actor.workspaceId}&order=created_at.desc`)
        return c.json({ data: rows })
      }
      return c.json({ data: memoryCampaigns.filter(cm => cm.workspace_id === actor.workspaceId) })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.post('/campaigns', async (c) => {
    const env = deps.localEnv(c.env)
    const parsed = campaignCreateSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid campaign configuration.' } }, 422)

    try {
      const actor = await deps.requireActor(c, 'workflows.manage', 'ai_funnel')
      if (configured(env)) {
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, '/rest/v1/campaigns', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            workspace_id: actor.workspaceId,
            ...parsed.data,
            client_approved: false,
            status: 'draft',
          }),
        })
        return c.json({ data: rows[0] }, 201)
      }
      const item: CampaignItem = {
        id: `camp-${crypto.randomUUID().slice(0, 8)}`,
        workspace_id: actor.workspaceId,
        name: parsed.data.name,
        objective: parsed.data.objective,
        direction: parsed.data.direction,
        channel: parsed.data.channel,
        funnel_id: parsed.data.funnel_id,
        message_template: parsed.data.message_template,
        audience_filter: parsed.data.audience_filter,
        ai_instructions: parsed.data.ai_instructions,
        client_approved: false,
        status: 'draft',
        created_at: new Date().toISOString(),
      }
      memoryCampaigns.unshift(item)
      return c.json({ data: item }, 201)
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.post('/campaigns/:id/approve', async (c) => {
    const env = deps.localEnv(c.env)
    const id = c.req.param('id')
    try {
      const actor = await deps.requireActor(c, 'workflows.manage', 'ai_funnel')
      const now = new Date().toISOString()
      if (configured(env)) {
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, `/rest/v1/campaigns?id=eq.${id}&workspace_id=eq.${actor.workspaceId}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ client_approved: true, approved_at: now, approved_by: actor.userId, status: 'active', updated_at: now }),
        })
        if (!rows[0]) return c.json({ error: { code: 'NOT_FOUND', message: 'Campaign not found.' } }, 404)
        return c.json({ data: rows[0] })
      }
      const camp = memoryCampaigns.find(cm => cm.id === id && cm.workspace_id === actor.workspaceId)
      if (!camp) return c.json({ error: { code: 'NOT_FOUND', message: 'Campaign not found.' } }, 404)
      camp.client_approved = true
      camp.approved_at = now
      camp.status = 'active'
      return c.json({ data: camp })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.post('/campaigns/:id/status', async (c) => {
    const env = deps.localEnv(c.env)
    const id = c.req.param('id')
    const parsed = z.object({ status: z.enum(['active', 'paused', 'stopped']) }).safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Choose active, paused, or stopped.' } }, 422)

    try {
      const actor = await deps.requireActor(c, 'workflows.manage', 'ai_funnel')
      if (configured(env)) {
        const existing = await supabaseRequest<Array<{ direction: string; client_approved: boolean }>>(env, actor.accessToken, `/rest/v1/campaigns?select=direction,client_approved&id=eq.${id}&workspace_id=eq.${actor.workspaceId}&limit=1`)
        if (!existing[0]) return c.json({ error: { code: 'NOT_FOUND', message: 'Campaign not found.' } }, 404)
        if (existing[0].direction === 'outbound' && parsed.data.status === 'active' && !existing[0].client_approved) {
          return c.json({ error: { code: 'APPROVAL_REQUIRED', message: 'Outbound campaigns require client approval before activation.' } }, 409)
        }
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, `/rest/v1/campaigns?id=eq.${id}&workspace_id=eq.${actor.workspaceId}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ status: parsed.data.status, updated_at: new Date().toISOString() }),
        })
        return c.json({ data: rows[0] })
      }
      const camp = memoryCampaigns.find(cm => cm.id === id && cm.workspace_id === actor.workspaceId)
      if (!camp) return c.json({ error: { code: 'NOT_FOUND', message: 'Campaign not found.' } }, 404)
      if (camp.direction === 'outbound' && parsed.data.status === 'active' && !camp.client_approved) {
        return c.json({ error: { code: 'APPROVAL_REQUIRED', message: 'Outbound campaigns require client approval before activation.' } }, 409)
      }
      camp.status = parsed.data.status
      return c.json({ data: camp })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.post('/campaigns/:id/dispatch', async (c) => {
    const env = deps.localEnv(c.env)
    const id = c.req.param('id')
    try {
      const { workspaceId, accessToken, isPlatformAdmin } = await deps.requireActor(c, 'workflows.manage', 'ai_funnel')
      const live = configured(env)
      const campaign = live
        ? (await supabaseRequest<CampaignItem[]>(env, accessToken,
            `/rest/v1/campaigns?select=*&id=eq.${encodeURIComponent(id)}&workspace_id=eq.${encodeURIComponent(workspaceId)}&limit=1`))[0]
        : memoryCampaigns.find(cm => cm.id === id && cm.workspace_id === workspaceId)
      if (!campaign || campaign.workspace_id !== workspaceId || campaign.id !== id) {
        return c.json({ error: { code: 'NOT_FOUND', message: 'Campaign not found.' } }, 404)
      }
      // Platform admins can administer a campaign without a membership in its workspace.
      const result = await queueCampaign(env, campaign, isPlatformAdmin ? undefined : accessToken, live ? undefined : {
        leads: deps.memoryLeads.filter(l => l.workspace_id === workspaceId && !l.archived_at),
        suppressions: memorySuppressions.filter(s => s.workspace_id === workspaceId),
        emails: memoryEmailSuppressions.filter(s => s.workspace_id === workspaceId),
        jobs: campaignJobs,
      })
      return c.json({ data: result })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.get('/campaigns/:id/jobs', async (c) => {
    try {
      const { workspaceId } = await deps.requireActor(c, 'workflows.read', 'ai_funnel')
      const counts = await campaignJobCounts(deps.localEnv(c.env), workspaceId, c.req.param('id'), campaignJobs)
      return c.json({ data: counts })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  // ----------------------------------------------------------------------------
  // 4. Anonymous Website Visitor Tracking & Consented Linkage
  // ----------------------------------------------------------------------------
  router.post('/public/visitor-events', async (c) => {
    const env = deps.localEnv(c.env)
    const parsed = visitorEventSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid visitor event payload.' } }, 422)

    if (configured(env)) {
      try {
        const wsRows = await supabaseServiceRequest<Array<{ id: string }>>(env, `/rest/v1/workspaces?select=id&slug=eq.${encodeURIComponent(parsed.data.workspace_slug)}&status=eq.active&limit=1`)
        const wsId = wsRows[0]?.id
        if (!wsId) return c.json({ error: { code: 'WORKSPACE_NOT_FOUND', message: 'Workspace not found.' } }, 404)
        const sessions = await supabaseServiceRequest<Array<{ id: string }>>(env, '/rest/v1/visitor_sessions?on_conflict=workspace_id,session_key', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
          body: JSON.stringify({
            workspace_id: wsId,
            session_key: parsed.data.session_key,
            utm_source: parsed.data.utm_source ?? null,
            utm_medium: parsed.data.utm_medium ?? null,
            utm_campaign: parsed.data.utm_campaign ?? null,
            referrer_url: parsed.data.referrer_url ?? null,
            landing_url: parsed.data.page_url ?? null,
            consent_granted: parsed.data.consent_granted,
          }),
        })
        const sessionId = sessions[0]?.id
        if (sessionId) {
          await supabaseServiceRequest(env, '/rest/v1/visitor_events', {
            method: 'POST',
            body: JSON.stringify({
              workspace_id: wsId,
              session_id: sessionId,
              event_type: parsed.data.event_type,
              page_url: parsed.data.page_url ?? null,
              event_metadata: parsed.data.metadata,
            }),
          })
        }
        return c.json({ data: { recorded: true, anonymous: true, session_id: sessionId } }, 201)
      } catch (error) { return deps.errorResponse(c, error) }
    }

    let session = memoryVisitorSessions.find(s => s.session_key === parsed.data.session_key)
    if (!session) {
      session = {
        id: `vs-${crypto.randomUUID().slice(0, 8)}`,
        workspace_id: deps.demoWorkspace,
        session_key: parsed.data.session_key,
        utm_source: parsed.data.utm_source,
        utm_medium: parsed.data.utm_medium,
        utm_campaign: parsed.data.utm_campaign,
        landing_url: parsed.data.page_url,
        consent_granted: parsed.data.consent_granted,
        linked_lead_id: null,
        events: [],
        created_at: new Date().toISOString(),
      }
      memoryVisitorSessions.unshift(session)
    }
    session.events.push({ event_type: parsed.data.event_type, page_url: parsed.data.page_url, created_at: new Date().toISOString() })
    return c.json({ data: { recorded: true, anonymous: !session.linked_lead_id, session_id: session.id } }, 201)
  })

  router.get('/visitor-sessions', async (c) => {
    const env = deps.localEnv(c.env)
    try {
      const actor = await deps.requireActor(c, 'leads.read', 'ai_funnel')
      if (configured(env)) {
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, `/rest/v1/visitor_sessions?select=*&workspace_id=eq.${actor.workspaceId}&order=created_at.desc&limit=50`)
        return c.json({ data: rows })
      }
      return c.json({ data: memoryVisitorSessions.filter(s => s.workspace_id === actor.workspaceId) })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  // ----------------------------------------------------------------------------
  // 5. Follow-up Tasks & Human Handover (with AI Pause & Resume)
  // ----------------------------------------------------------------------------
  router.get('/tasks', async (c) => {
    const env = deps.localEnv(c.env)
    try {
      const actor = await deps.requireActor(c, 'leads.read', 'ai_funnel')
      if (configured(env)) {
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, `/rest/v1/follow_up_tasks?select=*&workspace_id=eq.${actor.workspaceId}&order=created_at.desc&limit=100`)
        return c.json({ data: rows })
      }
      return c.json({ data: memoryTasks.filter(t => t.workspace_id === actor.workspaceId) })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.post('/tasks', async (c) => {
    const env = deps.localEnv(c.env)
    const parsed = followUpTaskCreateSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid follow-up task payload.' } }, 422)

    try {
      const actor = await deps.requireActor(c, 'leads.manage', 'ai_funnel')
      if (configured(env)) {
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, '/rest/v1/follow_up_tasks', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ workspace_id: actor.workspaceId, ...parsed.data }),
        })
        return c.json({ data: rows[0] }, 201)
      }
      const task: FollowUpTaskItem = {
        id: `task-${crypto.randomUUID().slice(0, 8)}`,
        workspace_id: actor.workspaceId,
        ...parsed.data,
        status: 'open',
        created_at: new Date().toISOString(),
      }
      memoryTasks.unshift(task)
      return c.json({ data: task }, 201)
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.patch('/tasks/:id', async (c) => {
    const env = deps.localEnv(c.env)
    const id = c.req.param('id')
    const parsed = followUpTaskOutcomeSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid task outcome payload.' } }, 422)

    try {
      const actor = await deps.requireActor(c, 'leads.manage', 'ai_funnel')
      const completedAt = parsed.data.status === 'completed' ? new Date().toISOString() : undefined
      if (configured(env)) {
        const rows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, `/rest/v1/follow_up_tasks?id=eq.${id}&workspace_id=eq.${actor.workspaceId}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({ ...parsed.data, completed_at: completedAt ?? null }),
        })
        if (!rows[0]) return c.json({ error: { code: 'NOT_FOUND', message: 'Task not found.' } }, 404)
        await deps.recordNotification?.(env, actor.workspaceId, 'task_updated', `Task ${parsed.data.status}: ${String(rows[0].title ?? 'Follow-up Task')}`, parsed.data.outcome_notes || `Task marked as ${parsed.data.status}.`)
        return c.json({ data: rows[0] })
      }
      const task = memoryTasks.find(t => t.id === id && t.workspace_id === actor.workspaceId)
      if (!task) return c.json({ error: { code: 'NOT_FOUND', message: 'Task not found.' } }, 404)
      task.status = parsed.data.status
      task.outcome = parsed.data.outcome
      task.outcome_notes = parsed.data.outcome_notes
      await deps.recordNotification?.(env, actor.workspaceId, 'task_updated', `Task ${task.status}: ${task.title}`, task.outcome_notes || `Task marked as ${task.status}.`)
      return c.json({ data: task })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.post('/leads/:id/conversation/handover', async (c) => {
    const env = deps.localEnv(c.env)
    const leadId = c.req.param('id')
    const parsed = z.object({
      reason: z.string().min(3).max(500).default('Human advisor requested'),
      assigned_agent_id: z.string().optional(),
    }).safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) return c.json({ error: { code: 'VALIDATION_ERROR', message: 'Provide a valid handover reason.' } }, 422)

    try {
      const actor = await deps.requireActor(c, 'leads.manage', 'ai_funnel')
      const now = new Date().toISOString()
      if (configured(env)) {
        await supabaseRequest(env, actor.accessToken, `/rest/v1/conversations?lead_id=eq.${leadId}&workspace_id=eq.${actor.workspaceId}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'waiting_human', handoff_reason: parsed.data.reason, updated_at: now }),
        })
        const taskRows = await supabaseRequest<Array<Record<string, unknown>>>(env, actor.accessToken, '/rest/v1/follow_up_tasks', {
          method: 'POST',
          headers: { Prefer: 'return=representation' },
          body: JSON.stringify({
            workspace_id: actor.workspaceId,
            lead_id: leadId,
            assigned_agent_id: parsed.data.assigned_agent_id ?? null,
            task_type: 'handover',
            title: 'Human Conversation Handover',
            description: parsed.data.reason,
            priority: 'high',
          }),
        })
        await deps.recordNotification?.(env, actor.workspaceId, 'handover', 'Human Handover Requested', parsed.data.reason)
        await ingestWorkflowEvent(env, {
          workspace_id: actor.workspaceId,
          event_type: 'conversation.human_handover',
          entity_type: 'lead',
          entity_id: leadId,
          source: 'conversation_handover',
          idempotency_key: `handover:${actor.workspaceId}:${leadId}:${now}`,
          schema_version: '1.0',
          payload: { lead_id: leadId, reason: parsed.data.reason },
        }).catch(() => undefined)
        return c.json({ data: { status: 'waiting_human', ai_paused: true, task: taskRows[0] ?? null } })
      }

      const conv = deps.memoryConversations.find(cv => cv.lead_id === leadId && cv.workspace_id === actor.workspaceId)
      if (conv) {
        conv.status = 'waiting_human'
        conv.handoff_reason = parsed.data.reason
        conv.updated_at = now
      }
      const task: FollowUpTaskItem = {
        id: `task-${crypto.randomUUID().slice(0, 8)}`,
        workspace_id: actor.workspaceId,
        lead_id: leadId,
        assigned_agent_id: parsed.data.assigned_agent_id,
        task_type: 'handover',
        title: 'Human Conversation Handover',
        description: parsed.data.reason,
        priority: 'high',
        status: 'open',
        created_at: now,
      }
      memoryTasks.unshift(task)
      await deps.recordNotification?.(env, actor.workspaceId, 'handover', 'Human Handover Requested', parsed.data.reason)
      await ingestWorkflowEvent(env, {
        workspace_id: actor.workspaceId,
        event_type: 'conversation.human_handover',
        entity_type: 'lead',
        entity_id: leadId,
        source: 'conversation_handover',
        idempotency_key: `handover:${actor.workspaceId}:${leadId}:${now}`,
        schema_version: '1.0',
        payload: { lead_id: leadId, reason: parsed.data.reason },
      }).catch(() => undefined)
      return c.json({ data: { status: 'waiting_human', ai_paused: true, task } })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  router.post('/leads/:id/conversation/resume-ai', async (c) => {
    const env = deps.localEnv(c.env)
    const leadId = c.req.param('id')
    try {
      const actor = await deps.requireActor(c, 'leads.manage', 'ai_funnel')
      const now = new Date().toISOString()
      if (configured(env)) {
        await supabaseRequest(env, actor.accessToken, `/rest/v1/conversations?lead_id=eq.${leadId}&workspace_id=eq.${actor.workspaceId}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'open', updated_at: now }),
        })
        return c.json({ data: { status: 'open', ai_paused: false } })
      }
      const conv = deps.memoryConversations.find(cv => cv.lead_id === leadId && cv.workspace_id === actor.workspaceId)
      if (conv) {
        conv.status = 'open'
        conv.updated_at = now
      }
      return c.json({ data: { status: 'open', ai_paused: false } })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  // Appointment confirmation and cancellation are handled by scheduler-routes.ts

  // ----------------------------------------------------------------------------
  // 7. Data-Grounded Conversion Intelligence (Persisted Funnel Diagnostics)
  // ----------------------------------------------------------------------------
  router.get('/analytics/conversion-intelligence', async (c) => {
    const env = deps.localEnv(c.env)
    try {
      const actor = await deps.requireActor(c, 'leads.read', 'ai_funnel')
      let leadsList: Array<{ status: string; stage?: string; source?: string }> = []
      let aptsList: Array<{ status: string }> = []
      if (configured(env)) {
        const [lRows, aRows] = await Promise.all([
          supabaseRequest<Array<{ status: string; stage?: string; source?: string }>>(env, actor.accessToken, `/rest/v1/leads?select=status,stage,source&workspace_id=eq.${actor.workspaceId}`),
          supabaseRequest<Array<{ status: string }>>(env, actor.accessToken, `/rest/v1/appointments?select=status&workspace_id=eq.${actor.workspaceId}`),
        ])
        leadsList = lRows
        aptsList = aRows
      } else {
        leadsList = deps.memoryLeads
          .filter(l => l.workspace_id === actor.workspaceId)
          .map(l => ({ status: String(l.status ?? 'new'), stage: l.stage ? String(l.stage) : undefined, source: l.source ? String(l.source) : undefined }))
        aptsList = deps.memoryAppointments
          .filter(a => a.workspace_id === actor.workspaceId)
          .map(a => ({ status: String(a.status ?? 'PENDING') }))
      }

      const total = leadsList.length
      const qualified = leadsList.filter(l => l.status === 'qualified' || l.status === 'booked' || l.stage === 'QUALIFIED' || l.stage === 'APPOINTMENT_BOOKED').length
      const booked = aptsList.length
      const noShows = aptsList.filter(a => a.status.toUpperCase() === 'NO_SHOW').length
      const attended = aptsList.filter(a => ['COMPLETED', 'VISITED'].includes(a.status.toUpperCase())).length

      const findings: Array<{ problem: string; evidence: string; likely_cause: string; impact: string; recommendation: string }> = []
      if (qualified > booked) {
        findings.push({
          problem: 'Qualified leads not converting to bookings',
          evidence: `${qualified} qualified leads vs ${booked} appointments created`,
          likely_cause: 'Prospects may be dropping off before slot selection or awaiting manual confirmation',
          impact: `${qualified - booked} qualified opportunities without scheduled appointments`,
          recommendation: 'Enable automated slot offers or assign pending booking follow-up tasks within 15 minutes.',
        })
      }
      if (noShows > 0) {
        findings.push({
          problem: 'Missed appointments impacting show-up rate',
          evidence: `${noShows} of ${booked} appointments marked NO_SHOW`,
          likely_cause: 'Insufficient pre-appointment reminders or unconfirmed manual slots',
          impact: `${Math.round((noShows / Math.max(1, booked)) * 100)}% appointment leakage`,
          recommendation: 'Activate AI No-Show Recovery and T-2h reminders.',
        })
      }

      return c.json({
        data: {
          funnel_counts: { enquiries_received: total, qualified, booked, attended, no_shows: noShows },
          findings,
        },
      })
    } catch (error) { return deps.errorResponse(c, error) }
  })

  return router
}
