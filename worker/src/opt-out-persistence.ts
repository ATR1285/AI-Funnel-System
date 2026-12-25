import type { OptOutScope } from '../../packages/automations/src/policies/opt-out-classifier.ts'
import { logEvent } from './logger.ts'
import type { ScheduledActionRecord } from './scheduler.ts'
import { configured, supabaseServiceRequest, SupabaseHttpError, type PrivilegedEnv } from './supabase.ts'

export type PersistableOptOutScope = Exclude<OptOutScope, 'none'>

export type OptOutStepName =
  | 'lead_opt_out'
  | 'communication_preferences'
  | 'suppression'
  | 'cancel_scheduled_actions'

export type OptOutPersistenceResult = {
  success: boolean
  scope: PersistableOptOutScope
  leadId: string
  workspaceId: string
  completedSteps: OptOutStepName[]
  failedStep: OptOutStepName | null
  retryable: boolean
  errorCode: string | null
  cancelledActions: number
  deduplicated?: boolean
}

export type DemoSuppressionItem = {
  workspace_id: string
  channel: string
  contact_identifier: string
  reason: string
  suppressed_at: string
}

export type DemoEmailSuppressionItem = {
  id: string
  workspace_id: string
  email_normalized: string
  reason: 'unsubscribe' | 'hard_bounce' | 'complaint' | 'manual'
  source: string
  created_at: string
}

export type OptOutDemoStores = {
  memoryLeads?: Array<Record<string, any>>
  memorySuppressions?: DemoSuppressionItem[]
  memoryEmailSuppressions?: DemoEmailSuppressionItem[]
  memoryScheduledActions?: ScheduledActionRecord[]
}

export type PersistOptOutInput = {
  workspaceId: string
  leadId: string
  scope: PersistableOptOutScope
  reason?: string
  source?: string
  providerMessageId?: string
  classificationReason?: string
  email?: string | null
  phone?: string | null
  maxCasAttempts?: number
  maxTransientRetries?: number
  demoStores?: OptOutDemoStores
}

function isValidNonMutatingTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !Number.isNaN(Date.parse(value))
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof SupabaseHttpError) {
    return err.status === 408 || err.status === 429 || err.status >= 500
  }
  if (err instanceof Error) {
    return err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout|network|fetch/i.test(err.message)
  }
  return false
}

function normalizeEmail(raw?: string | null): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : ''
}

function normalizePhoneDigits(raw?: string | null): string {
  return typeof raw === 'string' ? raw.replace(/\D/g, '') : ''
}

function buildSuppressionIdentifiers(
  scope: PersistableOptOutScope,
  email: string,
  phoneDigits: string
): Array<{ channel: 'all' | 'email' | 'whatsapp'; contact_identifier: string }> {
  const out: Array<{ channel: 'all' | 'email' | 'whatsapp'; contact_identifier: string }> = []
  if (scope === 'global') {
    if (email) out.push({ channel: 'all', contact_identifier: email })
    if (phoneDigits) out.push({ channel: 'all', contact_identifier: phoneDigits })
  } else if (scope === 'email') {
    if (email) out.push({ channel: 'email', contact_identifier: email })
  } else if (scope === 'whatsapp') {
    if (phoneDigits) out.push({ channel: 'whatsapp', contact_identifier: phoneDigits })
  }
  return out
}

function shouldCancelActionForScope(action: { action_type?: string; payload?: Record<string, unknown> }, scope: PersistableOptOutScope): boolean {
  if (scope === 'global') return true
  const actionType = String(action.action_type ?? '')
  const channel = String(action.payload?.channel ?? '').toLowerCase()
  if (scope === 'email') {
    return actionType === 'email_dispatch' || channel === 'email'
  }
  if (scope === 'whatsapp') {
    return actionType === 'whatsapp_dispatch' || channel === 'whatsapp'
  }
  return false
}

function mergePreferencesForOptOut(
  existing: Record<string, unknown>,
  scope: PersistableOptOutScope,
  meta: { now: string; reason: string; source?: string; providerMessageId?: string }
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing }
  if (scope === 'global') {
    merged.opted_out = true
    merged.opted_out_at = existing.opted_out_at ?? meta.now
    merged.opted_out_reason = meta.reason
  } else if (scope === 'email') {
    merged.email_consent = false
    merged.email_opted_out_at = existing.email_opted_out_at ?? meta.now
    merged.email_opted_out_reason = meta.reason
  } else if (scope === 'whatsapp') {
    merged.whatsapp_consent = false
    merged.whatsapp_opted_out_at = existing.whatsapp_opted_out_at ?? meta.now
    merged.whatsapp_opted_out_reason = meta.reason
  }
  if (meta.source) {
    merged.last_opt_out_source = meta.source
  }
  if (meta.providerMessageId) {
    merged.last_opt_out_message_id = meta.providerMessageId
  }
  return merged
}

async function runWithTransientRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number
): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (err) {
      if (!isRetryableError(err) || attempt >= maxRetries) {
        throw err
      }
      attempt += 1
    }
  }
}

/**
 * Shared opt-out persistence helper (live Supabase + demo memory).
 *
 * Write order for `scope: 'global'`:
 *   1. `leads.opt_out = true` (immediate strongest safety signal)
 *   2. CAS merge `communication_preferences.opted_out = true`
 *   3. Upsert global suppression in `suppression_list` (`channel: 'all'`)
 *   4. Cancel pending/retry `scheduled_actions` for this workspace + lead
 *
 * For `scope: 'email' | 'whatsapp'`:
 *   - NEVER sets `leads.opt_out = true`
 *   - NEVER weakens an existing global opt-out
 *   - Preserves unrelated preferences and other channel permissions
 *
 * Note: Separate PostgREST writes are NOT transactionally atomic.
 * Partial failures return `success: false` with `completedSteps` and `failedStep`
 * so retries can safely complete remaining steps without duplicating suppressions.
 */
export async function persistOptOut(
  env: PrivilegedEnv,
  input: PersistOptOutInput
): Promise<OptOutPersistenceResult> {
  const workspaceId = input.workspaceId?.trim() ?? ''
  const leadId = input.leadId?.trim() ?? ''
  const scope = input.scope
  const reason = (input.reason ?? input.classificationReason ?? 'customer_requested_opt_out').slice(0, 300)
  const completedSteps: OptOutStepName[] = []

  if (!workspaceId || !leadId || (scope !== 'global' && scope !== 'email' && scope !== 'whatsapp')) {
    return {
      success: false,
      scope,
      leadId,
      workspaceId,
      completedSteps,
      failedStep: scope === 'global' ? 'lead_opt_out' : 'communication_preferences',
      retryable: false,
      errorCode: 'INVALID_OPT_OUT_INPUT',
      cancelledActions: 0,
    }
  }

  const now = new Date().toISOString()
  const maxCasAttempts = Math.max(1, Math.min(5, input.maxCasAttempts ?? 2))
  const maxTransientRetries = Math.max(0, Math.min(3, input.maxTransientRetries ?? 1))

  // ---------------------------------------------------------------------------
  // Demo Mode (in-memory stores)
  // ---------------------------------------------------------------------------
  if (!configured(env)) {
    const stores = input.demoStores ?? {}
    const lead = stores.memoryLeads?.find(
      (l) => l.id === leadId && l.workspace_id === workspaceId
    )
    if (!lead) {
      return {
        success: false,
        scope,
        leadId,
        workspaceId,
        completedSteps,
        failedStep: scope === 'global' ? 'lead_opt_out' : 'communication_preferences',
        retryable: false,
        errorCode: 'LEAD_NOT_FOUND',
        cancelledActions: 0,
      }
    }

    if (scope === 'global') {
      lead.opt_out = true
      completedSteps.push('lead_opt_out')
    }

    const existingPrefs =
      lead.communication_preferences && typeof lead.communication_preferences === 'object' && !Array.isArray(lead.communication_preferences)
        ? (lead.communication_preferences as Record<string, unknown>)
        : {}
    lead.communication_preferences = mergePreferencesForOptOut(existingPrefs, scope, {
      now,
      reason,
      source: input.source,
      providerMessageId: input.providerMessageId,
    })
    completedSteps.push('communication_preferences')

    const email = normalizeEmail(input.email ?? (lead.email_normalized ?? lead.email))
    const phoneDigits = normalizePhoneDigits(input.phone ?? (lead.whatsapp_number ?? lead.phone_normalized ?? lead.phone))
    const identifiers = buildSuppressionIdentifiers(scope, email, phoneDigits)

    if (stores.memorySuppressions) {
      for (const entry of identifiers) {
        const exists = stores.memorySuppressions.some(
          (s) =>
            s.workspace_id === workspaceId &&
            s.channel === entry.channel &&
            s.contact_identifier === entry.contact_identifier
        )
        if (!exists) {
          stores.memorySuppressions.push({
            workspace_id: workspaceId,
            channel: entry.channel,
            contact_identifier: entry.contact_identifier,
            reason,
            suppressed_at: now,
          })
        }
      }
    }
    if ((scope === 'email' || scope === 'global') && email && stores.memoryEmailSuppressions) {
      const exists = stores.memoryEmailSuppressions.some(
        (s) => s.workspace_id === workspaceId && s.email_normalized === email
      )
      if (!exists) {
        stores.memoryEmailSuppressions.push({
          id: `esup-${crypto.randomUUID().slice(0, 8)}`,
          workspace_id: workspaceId,
          email_normalized: email,
          reason: 'unsubscribe',
          source: input.source ?? 'inbound_message',
          created_at: now,
        })
      }
    }
    completedSteps.push('suppression')

    let cancelledActions = 0
    if (stores.memoryScheduledActions) {
      for (const act of stores.memoryScheduledActions) {
        if (
          act.workspace_id === workspaceId &&
          act.entity_type === 'lead' &&
          act.entity_id === leadId &&
          (act.state === 'pending' || act.state === 'retry') &&
          shouldCancelActionForScope(act, scope)
        ) {
          act.state = 'cancelled'
          act.last_error = `opt_out_${scope}`
          act.locked_until = null
          act.updated_at = now
          cancelledActions += 1
        }
      }
    }
    completedSteps.push('cancel_scheduled_actions')

    return {
      success: true,
      scope,
      leadId,
      workspaceId,
      completedSteps,
      failedStep: null,
      retryable: false,
      errorCode: null,
      cancelledActions,
    }
  }

  // ---------------------------------------------------------------------------
  // Live Supabase Mode
  // ---------------------------------------------------------------------------
  const leadFilter = `id=eq.${encodeURIComponent(leadId)}&workspace_id=eq.${encodeURIComponent(workspaceId)}`

  // Step 1 (global only): set leads.opt_out = true FIRST as strongest safety signal
  if (scope === 'global') {
    try {
      const updated = await runWithTransientRetry(
        () =>
          supabaseServiceRequest<Array<{ id: string }>>(env, `/rest/v1/leads?${leadFilter}`, {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({ opt_out: true }),
          }),
        maxTransientRetries
      )
      if (!Array.isArray(updated) || updated.length === 0) {
        return {
          success: false,
          scope,
          leadId,
          workspaceId,
          completedSteps,
          failedStep: 'lead_opt_out',
          retryable: false,
          errorCode: 'LEAD_NOT_FOUND',
          cancelledActions: 0,
        }
      }
      completedSteps.push('lead_opt_out')
    } catch (err) {
      logEvent('warn', 'opt_out_lead_flag_failed', { workspaceId, leadId, scope })
      return {
        success: false,
        scope,
        leadId,
        workspaceId,
        completedSteps,
        failedStep: 'lead_opt_out',
        retryable: isRetryableError(err),
        errorCode: err instanceof SupabaseHttpError ? `HTTP_${err.status}` : 'LEAD_OPT_OUT_FAILED',
        cancelledActions: 0,
      }
    }
  }

  // Step 2: Read latest lead + CAS-merge communication_preferences without destroying other keys
  let resolvedEmail = normalizeEmail(input.email)
  let resolvedPhoneDigits = normalizePhoneDigits(input.phone)
  let prefsUpdated = false
  let lastPrefsError: unknown = null

  for (let attempt = 1; attempt <= maxCasAttempts; attempt++) {
    let leadRow: Record<string, any> | undefined
    try {
      const rows = await runWithTransientRetry(
        () =>
          supabaseServiceRequest<Array<Record<string, any>>>(
            env,
            `/rest/v1/leads?select=id,email_normalized,phone_normalized,whatsapp_number,opt_out,communication_preferences,updated_at&${leadFilter}&limit=1`
          ),
        maxTransientRetries
      )
      leadRow = rows[0]
    } catch (err) {
      lastPrefsError = err
      break
    }

    if (!leadRow) {
      return {
        success: false,
        scope,
        leadId,
        workspaceId,
        completedSteps,
        failedStep: 'communication_preferences',
        retryable: false,
        errorCode: 'LEAD_NOT_FOUND',
        cancelledActions: 0,
      }
    }

    if (!resolvedEmail) {
      resolvedEmail = normalizeEmail(leadRow.email_normalized)
    }
    if (!resolvedPhoneDigits) {
      resolvedPhoneDigits = normalizePhoneDigits(leadRow.whatsapp_number ?? leadRow.phone_normalized)
    }

    const existingPrefs = leadRow.communication_preferences
    if (existingPrefs !== null && existingPrefs !== undefined && (typeof existingPrefs !== 'object' || Array.isArray(existingPrefs))) {
      return {
        success: false,
        scope,
        leadId,
        workspaceId,
        completedSteps,
        failedStep: 'communication_preferences',
        retryable: false,
        errorCode: 'MALFORMED_PREFERENCES',
        cancelledActions: 0,
      }
    }

    const observedUpdatedAt = leadRow.updated_at
    if (!isValidNonMutatingTimestamp(observedUpdatedAt)) {
      return {
        success: false,
        scope,
        leadId,
        workspaceId,
        completedSteps,
        failedStep: 'communication_preferences',
        retryable: false,
        errorCode: 'INVALID_UPDATED_AT',
        cancelledActions: 0,
      }
    }

    const mergedPrefs = mergePreferencesForOptOut(
      (existingPrefs ?? {}) as Record<string, unknown>,
      scope,
      { now, reason, source: input.source, providerMessageId: input.providerMessageId }
    )

    try {
      const patchPayload = await runWithTransientRetry(
        () =>
          supabaseServiceRequest<unknown>(
            env,
            `/rest/v1/leads?${leadFilter}&updated_at=eq.${encodeURIComponent(observedUpdatedAt)}`,
            {
              method: 'PATCH',
              headers: { Prefer: 'return=representation' },
              body: JSON.stringify({
                communication_preferences: mergedPrefs,
                updated_at: now,
              }),
            }
          ),
        maxTransientRetries
      )
      if (Array.isArray(patchPayload) && patchPayload.length > 0) {
        prefsUpdated = true
        break
      }
      if (!Array.isArray(patchPayload)) {
        lastPrefsError = new Error('Unexpected non-array CAS patch response')
        break
      }
      // Empty array -> CAS conflict; reload and retry up to maxCasAttempts
    } catch (err) {
      lastPrefsError = err
      break
    }
  }

  if (!prefsUpdated) {
    const isConflict = lastPrefsError === null
    logEvent('warn', 'opt_out_preferences_failed', {
      workspaceId,
      leadId,
      scope,
      reason: isConflict ? 'cas_conflict_exhausted' : 'patch_failed',
    })
    return {
      success: false,
      scope,
      leadId,
      workspaceId,
      completedSteps,
      failedStep: 'communication_preferences',
      retryable: isConflict || isRetryableError(lastPrefsError),
      errorCode: isConflict
        ? 'CAS_CONFLICT'
        : lastPrefsError instanceof SupabaseHttpError
          ? `HTTP_${lastPrefsError.status}`
          : 'PREFERENCES_UPDATE_FAILED',
      cancelledActions: 0,
    }
  }
  completedSteps.push('communication_preferences')

  // Step 3: Upsert suppression records (idempotent via unique constraints)
  const identifiers = buildSuppressionIdentifiers(scope, resolvedEmail, resolvedPhoneDigits)
  try {
    for (const entry of identifiers) {
      await runWithTransientRetry(
        () =>
          supabaseServiceRequest(
            env,
            '/rest/v1/suppression_list?on_conflict=workspace_id,channel,contact_identifier',
            {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify({
                workspace_id: workspaceId,
                channel: entry.channel,
                contact_identifier: entry.contact_identifier,
                reason,
              }),
            }
          ),
        maxTransientRetries
      )
    }

    if ((scope === 'email' || scope === 'global') && resolvedEmail) {
      await runWithTransientRetry(
        () =>
          supabaseServiceRequest(
            env,
            '/rest/v1/email_suppressions?on_conflict=workspace_id,email_normalized',
            {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify({
                workspace_id: workspaceId,
                email_normalized: resolvedEmail,
                reason: 'unsubscribe',
                source: input.source ?? 'inbound_message',
              }),
            }
          ),
        maxTransientRetries
      )
    }
    completedSteps.push('suppression')
  } catch (err) {
    logEvent('warn', 'opt_out_suppression_failed', { workspaceId, leadId, scope })
    return {
      success: false,
      scope,
      leadId,
      workspaceId,
      completedSteps,
      failedStep: 'suppression',
      retryable: isRetryableError(err),
      errorCode: err instanceof SupabaseHttpError ? `HTTP_${err.status}` : 'SUPPRESSION_UPSERT_FAILED',
      cancelledActions: 0,
    }
  }

  // Step 4: Cancel queued pending/retry scheduled_actions for this workspace + lead
  let cancelledActions = 0
  try {
    const actions = await runWithTransientRetry(
      () =>
        supabaseServiceRequest<Array<{ id: string; action_type?: string; payload?: Record<string, unknown> }>>(
          env,
          `/rest/v1/scheduled_actions?select=id,action_type,payload&workspace_id=eq.${encodeURIComponent(workspaceId)}&entity_type=eq.lead&entity_id=eq.${encodeURIComponent(leadId)}&state=in.(pending,retry)`
        ),
      maxTransientRetries
    )
    const idsToCancel = (actions ?? []).filter((a) => shouldCancelActionForScope(a, scope)).map((a) => a.id)
    if (idsToCancel.length > 0) {
      const idList = idsToCancel.map((id) => encodeURIComponent(id)).join(',')
      const cancelled = await runWithTransientRetry(
        () =>
          supabaseServiceRequest<Array<{ id: string }>>(
            env,
            `/rest/v1/scheduled_actions?workspace_id=eq.${encodeURIComponent(workspaceId)}&id=in.(${idList})&state=in.(pending,retry)`,
            {
              method: 'PATCH',
              headers: { Prefer: 'return=representation' },
              body: JSON.stringify({
                state: 'cancelled',
                last_error: `opt_out_${scope}`,
                locked_until: null,
                updated_at: now,
              }),
            }
          ),
        maxTransientRetries
      )
      cancelledActions = Array.isArray(cancelled) ? cancelled.length : idsToCancel.length
    }
    completedSteps.push('cancel_scheduled_actions')
  } catch (err) {
    logEvent('warn', 'opt_out_cancel_actions_failed', { workspaceId, leadId, scope })
    return {
      success: false,
      scope,
      leadId,
      workspaceId,
      completedSteps,
      failedStep: 'cancel_scheduled_actions',
      retryable: isRetryableError(err),
      errorCode: err instanceof SupabaseHttpError ? `HTTP_${err.status}` : 'CANCEL_ACTIONS_FAILED',
      cancelledActions,
    }
  }

  return {
    success: true,
    scope,
    leadId,
    workspaceId,
    completedSteps,
    failedStep: null,
    retryable: false,
    errorCode: null,
    cancelledActions,
  }
}
