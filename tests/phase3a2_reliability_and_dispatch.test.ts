import test from 'node:test'
import assert from 'node:assert/strict'
import {
  claimInboundWebhookEvent,
  transitionInboundWebhookEvent,
  type DemoInboundEventRecord,
} from '../worker/src/inbound-webhook-events.ts'
import { dispatchDueActions } from '../worker/src/dispatch.ts'

const demoEnv = { DEMO_MODE: 'true' }
const liveEnv = {
  DEMO_MODE: 'false',
  ENABLE_BACKGROUND_DISPATCH: 'true',
  SUPABASE_URL: 'https://mock-proj.supabase.co',
  SUPABASE_ANON_KEY: 'mock-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
}
const wsA = '00000000-0000-4000-8000-000000000001'
const wsB = '00000000-0000-4000-8000-000000000002'

test('Inbound webhook claim — atomic claim, concurrent block, expired lease recovery, stale fencing token rejected', async () => {
  const store = new Map<string, DemoInboundEventRecord>()
  const t0 = 1_700_000_000_000

  // 1. Initial claim by worker-1
  const c1 = await claimInboundWebhookEvent(demoEnv, {
    workspaceId: wsA,
    provider: 'whatsapp',
    providerEventId: 'wamid-1',
    ownerToken: 'worker-1',
    leaseSeconds: 60,
    demoStore: store,
    nowMs: t0,
  })
  assert.equal(c1.claimStatus, 'claimed')
  assert.equal(c1.generation, 1)
  assert.equal(c1.attempts, 1)

  // 2. Concurrent claim by worker-2 while lease active -> in_progress
  const c2 = await claimInboundWebhookEvent(demoEnv, {
    workspaceId: wsA,
    provider: 'whatsapp',
    providerEventId: 'wamid-1',
    ownerToken: 'worker-2',
    leaseSeconds: 60,
    demoStore: store,
    nowMs: t0 + 10_000,
  })
  assert.equal(c2.claimStatus, 'in_progress')

  // 3. After lease expires, worker-2 reclaims with incremented fencing generation
  const c3 = await claimInboundWebhookEvent(demoEnv, {
    workspaceId: wsA,
    provider: 'whatsapp',
    providerEventId: 'wamid-1',
    ownerToken: 'worker-2',
    leaseSeconds: 60,
    demoStore: store,
    nowMs: t0 + 120_000,
  })
  assert.equal(c3.claimStatus, 'reclaimed')
  assert.equal(c3.generation, 2)
  assert.equal(c3.attempts, 2)

  // 4. Stale worker-1 cannot complete or fail the event
  const staleOk = await transitionInboundWebhookEvent(demoEnv, c1, 'completed', {
    demoStore: store,
    nowMs: t0 + 125_000,
  })
  assert.equal(staleOk, false)

  // 5. Current owner worker-2 marks completed
  const ownerOk = await transitionInboundWebhookEvent(demoEnv, c3, 'completed', {
    demoStore: store,
    nowMs: t0 + 125_000,
  })
  assert.equal(ownerOk, true)

  // 6. Replay after completion / restart returns completed
  const replay = await claimInboundWebhookEvent(demoEnv, {
    workspaceId: wsA,
    provider: 'whatsapp',
    providerEventId: 'wamid-1',
    ownerToken: 'worker-3',
    demoStore: store,
    nowMs: t0 + 200_000,
  })
  assert.equal(replay.claimStatus, 'completed')

  // 7. Workspace isolation: same providerEventId in wsB is independent
  const otherWs = await claimInboundWebhookEvent(demoEnv, {
    workspaceId: wsB,
    provider: 'whatsapp',
    providerEventId: 'wamid-1',
    ownerToken: 'worker-b',
    demoStore: store,
    nowMs: t0 + 200_000,
  })
  assert.equal(otherWs.claimStatus, 'claimed')
  assert.equal(otherWs.generation, 1)
})

test('Inbound webhook claim — retryable failure can be reclaimed; permanent failure stays blocked', async () => {
  const store = new Map<string, DemoInboundEventRecord>()
  const t0 = 1_700_000_000_000

  const r1 = await claimInboundWebhookEvent(demoEnv, {
    workspaceId: wsA,
    provider: 'whatsapp',
    providerEventId: 'wamid-retry',
    ownerToken: 'w1',
    demoStore: store,
    nowMs: t0,
  })
  assert.equal(
    await transitionInboundWebhookEvent(demoEnv, r1, 'failed_retryable', {
      errorCode: 'HTTP_503',
      demoStore: store,
      nowMs: t0 + 1000,
    }),
    true
  )
  const r2 = await claimInboundWebhookEvent(demoEnv, {
    workspaceId: wsA,
    provider: 'whatsapp',
    providerEventId: 'wamid-retry',
    ownerToken: 'w2',
    demoStore: store,
    nowMs: t0 + 2000,
  })
  assert.equal(r2.claimStatus, 'reclaimed')
  assert.equal(r2.generation, 2)

  // Permanent failure cannot be reclaimed
  assert.equal(
    await transitionInboundWebhookEvent(demoEnv, r2, 'failed_permanent', {
      errorCode: 'INVALID_PAYLOAD',
      demoStore: store,
      nowMs: t0 + 3000,
    }),
    true
  )
  const r3 = await claimInboundWebhookEvent(demoEnv, {
    workspaceId: wsA,
    provider: 'whatsapp',
    providerEventId: 'wamid-retry',
    ownerToken: 'w3',
    demoStore: store,
    nowMs: t0 + 900_000,
  })
  assert.equal(r3.claimStatus, 'failed_permanent')
})

test('Background dispatch — blocks waiting_human conversation and fails closed on DB error or tenant mismatch', async () => {
  const origFetch = globalThis.fetch
  let settledBody: Record<string, unknown> | null = null
  let providerCalled = false
  let convResponseStatus = 200
  let convRows: Array<Record<string, unknown>> = [{ id: 'conv-1', status: 'waiting_human' }]

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.includes('api.resend.com') || url.includes('graph.facebook.com')) {
      providerCalled = true
      throw new Error('Must not call outbound provider when conversation is held or unverifiable!')
    }
    if (url.includes('/rest/v1/rpc/claim_due_actions')) {
      return new Response(
        JSON.stringify([{
          id: 'act-1',
          workspace_id: wsA,
          execution_id: null,
          action_type: 'whatsapp_dispatch',
          entity_type: 'lead',
          entity_id: 'lead-1',
          attempts: 1,
          max_attempts: 5,
          idempotency_key: 'idem-1',
          payload: { lead_id: 'lead-1', body: 'Hello', conversation_id: 'conv-1' },
        }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/leads?')) {
      return new Response(
        JSON.stringify([{
          id: 'lead-1',
          name: 'Test Lead',
          email_normalized: 't@example.com',
          phone: '15550001111',
          whatsapp_number: '15550001111',
          company: 'Test',
          opt_out: false,
          communication_preferences: { whatsapp_consent: true },
        }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/conversations?')) {
      return new Response(JSON.stringify(convRows), { status: convResponseStatus })
    }
    if (method === 'PATCH' && url.includes('/rest/v1/scheduled_actions?')) {
      settledBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify([]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    // 1. waiting_human -> cancelled cleanly with human_handover_active
    await dispatchDueActions(liveEnv)
    assert.equal(providerCalled, false)
    assert.equal(settledBody?.state, 'cancelled')
    assert.equal(settledBody?.last_error, 'human_handover_active')

    // 2. Missing/mismatched conversation -> failed permanently, no provider call
    settledBody = null
    convRows = []
    await dispatchDueActions(liveEnv)
    assert.equal(providerCalled, false)
    assert.equal(settledBody?.state, 'failed')

    // 3. Conversation DB error (500) -> fails closed, no provider call
    settledBody = null
    convResponseStatus = 500
    await dispatchDueActions(liveEnv)
    assert.equal(providerCalled, false)
    assert.equal(settledBody?.state, 'retry')
  } finally {
    globalThis.fetch = origFetch
  }
})
