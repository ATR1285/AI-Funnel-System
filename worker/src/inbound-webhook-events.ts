import { configured, supabaseServiceRequest, type PrivilegedEnv } from './supabase.ts'

export type InboundEventProvider = 'whatsapp' | 'email' | 'web_chat' | 'telephony'
export type InboundEventState = 'claimed' | 'completed' | 'failed_retryable' | 'failed_permanent'
export type ClaimStatus = 'claimed' | 'reclaimed' | 'completed' | 'in_progress' | 'failed_permanent'

export type InboundWebhookEventClaim = {
  claimStatus: ClaimStatus
  eventId: string
  workspaceId: string
  provider: InboundEventProvider
  providerEventId: string
  ownerToken: string
  generation: number
  leaseUntil: string | null
  attempts: number
}

export type DemoInboundEventRecord = {
  id: string
  workspace_id: string
  provider: InboundEventProvider
  provider_event_id: string
  state: InboundEventState
  owner_token: string | null
  generation: number
  lease_until: string | null
  attempts: number
  last_error_code: string | null
  created_at: string
  updated_at: string
}

export const defaultDemoInboundEvents = new Map<string, DemoInboundEventRecord>()

function demoKey(workspaceId: string, provider: InboundEventProvider, providerEventId: string): string {
  return `${workspaceId}:${provider}:${providerEventId}`
}

/**
 * Atomically claims `(workspace_id, provider, provider_event_id)`.
 * - Live mode: calls `public.claim_inbound_webhook_event` RPC (INSERT ON CONFLICT + FOR UPDATE).
 * - Demo mode: mirrors identical lease, ownership, and generation/fencing semantics.
 */
export async function claimInboundWebhookEvent(
  env: PrivilegedEnv,
  params: {
    workspaceId: string
    provider: InboundEventProvider
    providerEventId: string
    ownerToken?: string
    leaseSeconds?: number
    demoStore?: Map<string, DemoInboundEventRecord>
    nowMs?: number
  }
): Promise<InboundWebhookEventClaim> {
  const ownerToken = params.ownerToken ?? `owner-${crypto.randomUUID()}`
  const leaseSeconds = Math.max(10, Math.min(3600, params.leaseSeconds ?? 120))
  const nowMs = params.nowMs ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const leaseIso = new Date(nowMs + leaseSeconds * 1000).toISOString()

  if (!configured(env)) {
    const store = params.demoStore ?? defaultDemoInboundEvents
    const key = demoKey(params.workspaceId, params.provider, params.providerEventId)
    const existing = store.get(key)
    if (!existing) {
      const rec: DemoInboundEventRecord = {
        id: crypto.randomUUID(),
        workspace_id: params.workspaceId,
        provider: params.provider,
        provider_event_id: params.providerEventId,
        state: 'claimed',
        owner_token: ownerToken,
        generation: 1,
        lease_until: leaseIso,
        attempts: 1,
        last_error_code: null,
        created_at: nowIso,
        updated_at: nowIso,
      }
      store.set(key, rec)
      return {
        claimStatus: 'claimed',
        eventId: rec.id,
        workspaceId: rec.workspace_id,
        provider: rec.provider,
        providerEventId: rec.provider_event_id,
        ownerToken,
        generation: rec.generation,
        leaseUntil: rec.lease_until,
        attempts: rec.attempts,
      }
    }

    if (existing.state === 'completed') {
      return {
        claimStatus: 'completed',
        eventId: existing.id,
        workspaceId: existing.workspace_id,
        provider: existing.provider,
        providerEventId: existing.provider_event_id,
        ownerToken,
        generation: existing.generation,
        leaseUntil: existing.lease_until,
        attempts: existing.attempts,
      }
    }

    if (existing.state === 'failed_permanent') {
      return {
        claimStatus: 'failed_permanent',
        eventId: existing.id,
        workspaceId: existing.workspace_id,
        provider: existing.provider,
        providerEventId: existing.provider_event_id,
        ownerToken,
        generation: existing.generation,
        leaseUntil: existing.lease_until,
        attempts: existing.attempts,
      }
    }

    const leaseActive =
      existing.state === 'claimed' &&
      existing.lease_until !== null &&
      Date.parse(existing.lease_until) > nowMs
    if (leaseActive) {
      return {
        claimStatus: 'in_progress',
        eventId: existing.id,
        workspaceId: existing.workspace_id,
        provider: existing.provider,
        providerEventId: existing.provider_event_id,
        ownerToken,
        generation: existing.generation,
        leaseUntil: existing.lease_until,
        attempts: existing.attempts,
      }
    }

    existing.state = 'claimed'
    existing.owner_token = ownerToken
    existing.generation += 1
    existing.lease_until = leaseIso
    existing.attempts += 1
    existing.updated_at = nowIso
    return {
      claimStatus: 'reclaimed',
      eventId: existing.id,
      workspaceId: existing.workspace_id,
      provider: existing.provider,
      providerEventId: existing.provider_event_id,
      ownerToken,
      generation: existing.generation,
      leaseUntil: existing.lease_until,
      attempts: existing.attempts,
    }
  }

  const rows = await supabaseServiceRequest<Array<{
    claim_status: ClaimStatus
    event_id: string
    generation: number
    lease_until: string | null
    attempts: number
  }>>(env, '/rest/v1/rpc/claim_inbound_webhook_event', {
    method: 'POST',
    body: JSON.stringify({
      p_workspace_id: params.workspaceId,
      p_provider: params.provider,
      p_provider_event_id: params.providerEventId,
      p_owner_token: ownerToken,
      p_lease_seconds: leaseSeconds,
    }),
  })
  const row = rows[0]
  if (!row) {
    throw new Error('claim_inbound_webhook_event returned no row.')
  }
  return {
    claimStatus: row.claim_status,
    eventId: row.event_id,
    workspaceId: params.workspaceId,
    provider: params.provider,
    providerEventId: params.providerEventId,
    ownerToken,
    generation: Number(row.generation),
    leaseUntil: row.lease_until,
    attempts: Number(row.attempts),
  }
}

/**
 * Transitions a claimed event to `completed`, `failed_retryable`, or `failed_permanent`.
 * Enforces workspace_id, event_id, owner_token, generation (fencing token), and state='claimed'
 * so a stale worker can never mutate an event after losing ownership.
 */
export async function transitionInboundWebhookEvent(
  env: PrivilegedEnv,
  claim: Pick<InboundWebhookEventClaim, 'workspaceId' | 'eventId' | 'ownerToken' | 'generation' | 'provider' | 'providerEventId'>,
  nextState: Exclude<InboundEventState, 'claimed'>,
  opts?: {
    errorCode?: string | null
    demoStore?: Map<string, DemoInboundEventRecord>
    nowMs?: number
  }
): Promise<boolean> {
  const nowIso = new Date(opts?.nowMs ?? Date.now()).toISOString()

  if (!configured(env)) {
    const store = opts?.demoStore ?? defaultDemoInboundEvents
    const key = demoKey(claim.workspaceId, claim.provider, claim.providerEventId)
    const existing = store.get(key)
    if (!existing) return false
    if (
      existing.id !== claim.eventId ||
      existing.workspace_id !== claim.workspaceId ||
      existing.owner_token !== claim.ownerToken ||
      existing.generation !== claim.generation ||
      existing.state !== 'claimed'
    ) {
      return false
    }
    existing.state = nextState
    existing.lease_until = null
    existing.last_error_code = opts?.errorCode ?? null
    existing.updated_at = nowIso
    return true
  }

  const filter = [
    `id=eq.${encodeURIComponent(claim.eventId)}`,
    `workspace_id=eq.${encodeURIComponent(claim.workspaceId)}`,
    `owner_token=eq.${encodeURIComponent(claim.ownerToken)}`,
    `generation=eq.${claim.generation}`,
    `state=eq.claimed`,
  ].join('&')

  const updated = await supabaseServiceRequest<Array<{ id: string }>>(
    env,
    `/rest/v1/inbound_webhook_events?${filter}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        state: nextState,
        lease_until: null,
        last_error_code: opts?.errorCode ?? null,
        updated_at: nowIso,
      }),
    }
  )
  return Array.isArray(updated) && updated.length === 1
}
