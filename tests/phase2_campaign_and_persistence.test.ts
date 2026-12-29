import test from 'node:test'
import assert from 'node:assert/strict'
import app from '../worker/src/app.ts'

const demoEnv = { DEMO_MODE: 'true', APP_ORIGIN: 'http://localhost:5173' }
const wsA = '00000000-0000-4000-8000-000000000001'
const clientHeaders = {
  Authorization: 'Bearer buildicy-session-client-token',
  'Content-Type': 'application/json',
}
const apexHeaders = {
  Authorization: 'Bearer buildicy-session-apex-token',
  'Content-Type': 'application/json',
}

test('Campaign Dispatch — live mode enforces opt_out, communication_preferences, consent, and suppression lists', async () => {
  const origFetch = globalThis.fetch
  const liveEnv = {
    APP_ORIGIN: 'http://localhost:5173',
    DEMO_MODE: 'false',
    SUPABASE_URL: 'https://mock-proj.supabase.co',
    SUPABASE_ANON_KEY: 'mock-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
  }

  let queriedLeadsSelect = ''
  let queriedSuppressions = false
  let queriedEmailSuppressions = false
  const inserted = new Map<string, { entity_id: string }>()
  let failQueue = false

  globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/auth/v1/user')) {
      return new Response(
        JSON.stringify({ id: 'user-live-1', email: 'owner@test.com', user_metadata: { role: 'owner' } }),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/workspace_memberships')) {
      return new Response(
        JSON.stringify([{
          workspace_id: wsA,
          role_id: 'role-owner-1',
          status: 'active',
          roles: { code: 'client_owner' },
          workspaces: { status: 'active' },
        }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/role_permissions')) {
      return new Response(
        JSON.stringify([{ permission_code: 'workflows.manage' }, { permission_code: 'leads.manage' }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/workspaces')) {
      return new Response(
        JSON.stringify([{ id: wsA, name: 'Live WS', status: 'active', package_code: 'growth' }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/workspace_entitlements') || url.includes('/rest/v1/workspace_modules')) {
      return new Response(
        JSON.stringify([{ module_code: 'ai_funnel', enabled: true, status: 'active' }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/campaigns?')) {
      return new Response(
        JSON.stringify([{ id: 'camp-live-1', workspace_id: wsA, name: 'Spring', direction: 'outbound',
          channel: 'email', client_approved: true, status: 'active', message_template: 'Hello {{name}}' }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/leads?')) {
      queriedLeadsSelect = url
      if (new URL(url).searchParams.get('offset') === '0') {
        return Response.json(Array.from({ length: 500 }, (_, index) => ({
          id: 'unconsented-' + index, communication_preferences: {},
        })))
      }
      return new Response(
        JSON.stringify([
          {
            id: 'lead-ok',
            name: 'Buyer',
            opt_out: false,
            stage: 'NURTURE',
            email_normalized: 'ok@example.com',
            communication_preferences: { email_consent: true, opted_out: false },
          },
          {
            id: 'lead-optout-col',
            opt_out: true,
            stage: 'NURTURE',
            email_normalized: 'optoutcol@example.com',
            communication_preferences: { email_consent: true, opted_out: false },
          },
          {
            id: 'lead-optout-pref',
            opt_out: false,
            stage: 'NURTURE',
            email_normalized: 'optoutpref@example.com',
            communication_preferences: { email_consent: true, opted_out: true },
          },
          {
            id: 'lead-no-consent',
            opt_out: false,
            stage: 'NURTURE',
            email_normalized: 'noconsent@example.com',
            communication_preferences: { email_consent: false },
          },
          {
            id: 'lead-suppressed-list',
            opt_out: false,
            stage: 'NURTURE',
            email_normalized: 'suppressed@example.com',
            communication_preferences: { email_consent: true },
          },
          {
            id: 'lead-email-bounced',
            opt_out: false,
            stage: 'NURTURE',
            email_normalized: 'bounced@example.com',
            communication_preferences: { email_consent: true },
          },
          {
            id: 'lead-disqualified-stage',
            opt_out: false,
            stage: 'DISQUALIFIED',
            email_normalized: 'disq@example.com',
            communication_preferences: { email_consent: true },
          },
        ]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/suppression_list?')) {
      queriedSuppressions = true
      if (new URL(url).searchParams.get('offset') === '0') {
        return Response.json(Array.from({ length: 500 }, (_, index) => ({
          channel: 'email', contact_identifier: 'other-' + index + '@example.org',
        })))
      }
      return new Response(JSON.stringify([{ channel: 'email', contact_identifier: 'suppressed@example.com' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/email_suppressions?')) {
      queriedEmailSuppressions = true
      return new Response(JSON.stringify([{ email_normalized: 'bounced@example.com' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/scheduled_actions?')) {
      if (failQueue) return Response.json({ message: 'Queue unavailable' }, { status: 503 })
      assert.equal(_init?.method, 'POST')
      assert.equal(new URL(url).searchParams.get('on_conflict'), 'workspace_id,idempotency_key')
      assert.equal(new Headers(_init?.headers).get('Prefer'), 'resolution=ignore-duplicates,return=representation')
      const rows = JSON.parse(String(_init?.body))
      assert.equal(rows.length, 1)
      const [row] = rows
      assert.equal(row.workspace_id, wsA)
      assert.equal(row.entity_type, 'lead')
      assert.equal(row.entity_id, 'lead-ok')
      assert.equal(row.action_type, 'email_dispatch')
      assert.equal(row.state, 'pending')
      assert.equal(row.payload.campaign_id, 'camp-live-1')
      assert.equal(row.payload.body, 'Hello Buyer')
      assert.equal(row.payload.subject, 'Spring')
      assert.ok(row.idempotency_key)
      if (inserted.has(row.idempotency_key)) return Response.json([])
      inserted.set(row.idempotency_key, row)
      return Response.json([{ entity_id: row.entity_id }], { status: 201 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const res = await app.request(
      '/api/v1/campaigns/camp-live-1/dispatch',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer live-user-token', 'Content-Type': 'application/json' },
      },
      liveEnv
    )
    assert.equal(res.status, 200)
    assert.ok(queriedLeadsSelect.includes('opt_out'), 'Live leads query must select opt_out')
    assert.ok(queriedLeadsSelect.includes('stage'), 'Live leads query must select stage')
    assert.ok(queriedSuppressions, 'Must query suppression_list')
    assert.ok(queriedEmailSuppressions, 'Must query email_suppressions for email campaigns')

    const body = (await res.json()) as {
      data: {
        dispatched_count: number
        blocked_count: number
        lead_ids: string[]
        blocked: Array<{ lead_id: string; reason_code: string }>
      }
    }
    assert.deepEqual(body.data.lead_ids, ['lead-ok'])
    assert.equal(body.data.dispatched_count, 1)
    assert.equal(body.data.blocked_count, 506)

    const reasonMap = Object.fromEntries(body.data.blocked.map((b) => [b.lead_id, b.reason_code]))
    assert.equal(reasonMap['lead-optout-col'], 'OPTED_OUT')
    assert.equal(reasonMap['lead-optout-pref'], 'OPTED_OUT')
    assert.equal(reasonMap['lead-no-consent'], 'MISSING_CHANNEL_CONSENT')
    assert.equal(reasonMap['lead-suppressed-list'], 'SUPPRESSED')
    assert.equal(reasonMap['lead-email-bounced'], 'SUPPRESSED')
    assert.equal(reasonMap['lead-disqualified-stage'], 'LIFECYCLE_BLOCKED')
    assert.equal(inserted.size, 1)
    const dispatch = () => app.request('/api/v1/campaigns/camp-live-1/dispatch', {
      method: 'POST', headers: { Authorization: 'Bearer live-user-token' },
    }, liveEnv)
    const repeat = (await (await dispatch()).json()).data
    assert.equal(repeat.queued_count, 0)
    assert.equal(repeat.duplicate_count, 1)
    assert.deepEqual(repeat.lead_ids, [])
    failQueue = true
    assert.equal((await dispatch()).status, 500)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Pipeline Execution Persistence — persists lead, onboarding, recovery, and error records with workspace isolation', async () => {
  // 1. Lead pipeline (blocked via opt-out)
  const leadRes = await app.request(
    '/api/v1/ai-agents/pipeline/run',
    {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        pipelineType: 'lead',
        leadId: 'lead-re-1',
        leadName: 'Persisted OptOut',
        serviceInquiry: 'Villa',
        optedOut: true,
      }),
    },
    demoEnv
  )
  assert.equal(leadRes.status, 201)
  const leadBody = (await leadRes.json()) as { data: { executionId: string; nextStep: string } }
  assert.ok(leadBody.data.executionId)
  assert.equal(leadBody.data.nextStep, 'opt_out_stop')

  // 2. Onboarding pipeline
  const onbRes = await app.request(
    '/api/v1/ai-agents/pipeline/run',
    {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        pipelineType: 'onboarding',
        businessName: 'Test Biz',
      }),
    },
    demoEnv
  )
  assert.equal(onbRes.status, 201)
  const onbBody = (await onbRes.json()) as { data: { executionId: string } }
  assert.ok(onbBody.data.executionId)

  // 3. Recovery pipeline
  const recRes = await app.request(
    '/api/v1/ai-agents/pipeline/run',
    {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        pipelineType: 'recovery',
        appointmentId: 'apt-3',
        leadName: 'NoShow Test',
        verifiedNoShow: true,
      }),
    },
    demoEnv
  )
  assert.equal(recRes.status, 201)
  const recBody = (await recRes.json()) as { data: { executionId: string } }
  assert.ok(recBody.data.executionId)

  // 4. Failed pipeline (cross-workspace override rejected 403 and persisted as failed)
  const failRes = await app.request(
    '/api/v1/ai-agents/pipeline/run',
    {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        pipelineType: 'lead',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        leadName: 'Cross WS',
      }),
    },
    demoEnv
  )
  assert.equal(failRes.status, 403)

  // Verify records exist in wsA executions with structured fields
  const listA = await app.request('/api/v1/ai-agents/executions', { headers: clientHeaders }, demoEnv)
  assert.equal(listA.status, 200)
  const execsA = (await listA.json()) as {
    data: Array<{
      id: string
      agentName: string
      validationStatus: string
      output: {
        execution_type?: string
        pipeline_id?: string
        status?: string
        outcome?: string
        next_step?: string
        error_code?: string | null
        started_at?: string
        completed_at?: string
        total_tokens?: number
      }
    }>
  }

  const leadRec = execsA.data.find((e) => e.id === leadBody.data.executionId)
  assert.ok(leadRec)
  assert.equal(leadRec.agentName, 'pipeline:lead')
  assert.equal(leadRec.output.execution_type, 'pipeline')
  assert.equal(leadRec.output.status, 'blocked')
  assert.equal(leadRec.output.next_step, 'opt_out_stop')
  assert.ok(leadRec.output.started_at && leadRec.output.completed_at)
  assert.equal(typeof leadRec.output.total_tokens, 'number')

  assert.ok(execsA.data.some((e) => e.id === onbBody.data.executionId && e.agentName === 'pipeline:onboarding'))
  assert.ok(execsA.data.some((e) => e.id === recBody.data.executionId && e.agentName === 'pipeline:recovery'))
  const failRec = execsA.data.find((e) => e.validationStatus === 'failed' && e.output.error_code === 'DNA_WORKSPACE_MISMATCH')
  assert.ok(failRec, 'Failed pipeline execution must be persisted with error_code')

  // Verify workspace isolation: Apex cannot see Prestige's pipeline executions
  const listApex = await app.request('/api/v1/ai-agents/executions', { headers: apexHeaders }, demoEnv)
  const execsApex = (await listApex.json()) as { data: Array<{ id: string }> }
  assert.equal(execsApex.data.some((e) => e.id === leadBody.data.executionId), false)
})

test('Pipeline Follow-up Enqueue — links execution_id, marks delivery pending, and deduplicates retries without idempotencyKey', async () => {
  const payload = {
    pipelineType: 'lead',
    leadId: 'lead-re-3',
    channel: 'whatsapp',
    bookingMode: 'manual',
    autoBookThreshold: 100,
    ignoreQuietHours: true,
    hoursSinceLastActivity: 24,
    attemptsSoFar: 0,
    messagesSentLast24h: 0,
    currentHourUtc: 14,
  }

  const firstRes = await app.request(
    '/api/v1/ai-agents/pipeline/run',
    { method: 'POST', headers: clientHeaders, body: JSON.stringify(payload) },
    demoEnv
  )
  assert.equal(firstRes.status, 201)
  const firstBody = (await firstRes.json()) as {
    data: {
      executionId: string
      nextStep: string
      queuedAction?: { id: string; execution_id: string; action_type: string; state: string; delivery_status: string }
    }
  }
  assert.equal(firstBody.data.nextStep, 'follow_up')
  assert.ok(firstBody.data.queuedAction, 'Eligible follow-up pipeline run must queue a scheduled action')
  assert.equal(firstBody.data.queuedAction.execution_id, firstBody.data.executionId)
  assert.equal(firstBody.data.queuedAction.action_type, 'whatsapp_dispatch')
  assert.equal(firstBody.data.queuedAction.delivery_status, 'pending')

  // Simulate an HTTP retry with NO idempotencyKey
  const retryRes = await app.request(
    '/api/v1/ai-agents/pipeline/run',
    { method: 'POST', headers: clientHeaders, body: JSON.stringify(payload) },
    demoEnv
  )
  assert.equal(retryRes.status, 201)
  const retryBody = (await retryRes.json()) as {
    data: {
      executionId: string
      queuedAction?: { id: string; execution_id: string; delivery_status: string }
    }
  }
  assert.ok(retryBody.data.queuedAction)
  assert.equal(
    retryBody.data.queuedAction.id,
    firstBody.data.queuedAction.id,
    'Retry without idempotencyKey must deduplicate to the same scheduled job'
  )
  assert.equal(retryBody.data.queuedAction.delivery_status, 'pending')
})
