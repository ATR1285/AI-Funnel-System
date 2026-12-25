import test from 'node:test'
import assert from 'node:assert/strict'
import { persistOptOut } from '../worker/src/opt-out-persistence.ts'
import type { ScheduledActionRecord } from '../worker/src/scheduler.ts'

const liveEnv = {
  DEMO_MODE: 'false',
  SUPABASE_URL: 'https://mock-proj.supabase.co',
  SUPABASE_ANON_KEY: 'mock-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
}
const demoEnv = { DEMO_MODE: 'true' }
const wsA = '00000000-0000-4000-8000-000000000001'
const wsB = '00000000-0000-4000-8000-000000000002'

test('Global opt-out (live) — writes opt_out=true FIRST, merges prefs via CAS, upserts global suppression, cancels actions', async () => {
  const origFetch = globalThis.fetch
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = []
  let observedPrefsPatchBody: Record<string, unknown> | null = null

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    calls.push({ method, url, body })

    if (method === 'PATCH' && url.includes('/rest/v1/leads?') && !url.includes('updated_at=eq.')) {
      return new Response(JSON.stringify([{ id: 'lead-1' }]), { status: 200 })
    }
    if (method === 'GET' && url.includes('/rest/v1/leads?')) {
      return new Response(
        JSON.stringify([{
          id: 'lead-1',
          email_normalized: 'buyer@example.com',
          phone_normalized: '15550001111',
          opt_out: true,
          updated_at: '2026-12-22T08:00:00.123456+00:00',
          communication_preferences: { custom_note: 'keep-me', email_consent: true, whatsapp_consent: true },
        }]),
        { status: 200 }
      )
    }
    if (method === 'PATCH' && url.includes('updated_at=eq.')) {
      observedPrefsPatchBody = body ?? null
      // Verify exact microsecond + %2B encoding
      assert.ok(url.includes('2026-12-22T08%3A00%3A00.123456%2B00%3A00'))
      return new Response(JSON.stringify([{ id: 'lead-1' }]), { status: 200 })
    }
    if (method === 'POST' && url.includes('/rest/v1/suppression_list')) {
      return new Response(null, { status: 201 })
    }
    if (method === 'POST' && url.includes('/rest/v1/email_suppressions')) {
      return new Response(null, { status: 201 })
    }
    if (method === 'GET' && url.includes('/rest/v1/scheduled_actions?')) {
      return new Response(
        JSON.stringify([
          { id: 'act-1', action_type: 'email_dispatch', payload: {} },
          { id: 'act-2', action_type: 'whatsapp_dispatch', payload: {} },
        ]),
        { status: 200 }
      )
    }
    if (method === 'PATCH' && url.includes('/rest/v1/scheduled_actions?')) {
      return new Response(JSON.stringify([{ id: 'act-1' }, { id: 'act-2' }]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const res = await persistOptOut(liveEnv, {
      workspaceId: wsA,
      leadId: 'lead-1',
      scope: 'global',
      source: 'whatsapp_webhook',
      providerMessageId: 'wamid-123',
      reason: 'explicit_global_stop_outreach',
    })

    assert.equal(res.success, true)
    assert.deepEqual(res.completedSteps, [
      'lead_opt_out',
      'communication_preferences',
      'suppression',
      'cancel_scheduled_actions',
    ])
    assert.equal(res.cancelledActions, 2)

    // Write order: opt_out PATCH must be first call
    assert.equal(calls[0].method, 'PATCH')
    assert.deepEqual(calls[0].body, { opt_out: true })

    // Existing preference key preserved
    const mergedPrefs = observedPrefsPatchBody?.communication_preferences as Record<string, unknown>
    assert.equal(mergedPrefs.opted_out, true)
    assert.equal(mergedPrefs.custom_note, 'keep-me')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Channel-specific opt-out (live) — email/whatsapp do NOT set global opt_out and preserve other channel consent', async () => {
  const origFetch = globalThis.fetch
  let touchedGlobalOptOut = false
  let savedPrefs: Record<string, unknown> = {}
  let cancelledUrl = ''

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined

    if (method === 'PATCH' && url.includes('/rest/v1/leads?') && !url.includes('updated_at=eq.')) {
      touchedGlobalOptOut = true
      return new Response(JSON.stringify([{ id: 'lead-2' }]), { status: 200 })
    }
    if (method === 'GET' && url.includes('/rest/v1/leads?')) {
      return new Response(
        JSON.stringify([{
          id: 'lead-2',
          email_normalized: 'ch@example.com',
          phone_normalized: '15550002222',
          opt_out: false,
          updated_at: '2026-12-22T08:00:00.000000+00:00',
          communication_preferences: { email_consent: true, whatsapp_consent: true, vip: true },
        }]),
        { status: 200 }
      )
    }
    if (method === 'PATCH' && url.includes('updated_at=eq.')) {
      savedPrefs = (body?.communication_preferences ?? {}) as Record<string, unknown>
      return new Response(JSON.stringify([{ id: 'lead-2' }]), { status: 200 })
    }
    if (method === 'POST' && (url.includes('/rest/v1/suppression_list') || url.includes('/rest/v1/email_suppressions'))) {
      return new Response(null, { status: 201 })
    }
    if (method === 'GET' && url.includes('/rest/v1/scheduled_actions?')) {
      return new Response(
        JSON.stringify([
          { id: 'act-email', action_type: 'email_dispatch', payload: {} },
          { id: 'act-wa', action_type: 'whatsapp_dispatch', payload: {} },
        ]),
        { status: 200 }
      )
    }
    if (method === 'PATCH' && url.includes('/rest/v1/scheduled_actions?')) {
      cancelledUrl = url
      return new Response(JSON.stringify([{ id: 'act-email' }]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const emailRes = await persistOptOut(liveEnv, {
      workspaceId: wsA,
      leadId: 'lead-2',
      scope: 'email',
      source: 'email_inbound',
    })
    assert.equal(emailRes.success, true)
    assert.equal(touchedGlobalOptOut, false)
    assert.equal(savedPrefs.email_consent, false)
    assert.equal(savedPrefs.whatsapp_consent, true)
    assert.equal(savedPrefs.vip, true)
    assert.ok(cancelledUrl.includes('act-email') && !cancelledUrl.includes('act-wa'))

    const waRes = await persistOptOut(liveEnv, {
      workspaceId: wsA,
      leadId: 'lead-2',
      scope: 'whatsapp',
      source: 'whatsapp_webhook',
    })
    assert.equal(waRes.success, true)
    assert.equal(touchedGlobalOptOut, false)
    assert.equal(savedPrefs.whatsapp_consent, false)
    assert.equal(savedPrefs.email_consent, true)
    assert.ok(cancelledUrl.includes('act-wa') && !cancelledUrl.includes('act-email'))
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Failure & retry handling — stops on Step 1 failure, handles CAS conflict retries, reports partial failure', async () => {
  const origFetch = globalThis.fetch
  let callCount = 0

  // 1. Failure at Step 1 (permanent 404/empty) does not continue
  globalThis.fetch = (async () => {
    callCount += 1
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const step1Fail = await persistOptOut(liveEnv, {
      workspaceId: wsA,
      leadId: 'missing-lead',
      scope: 'global',
    })
    assert.equal(step1Fail.success, false)
    assert.equal(step1Fail.failedStep, 'lead_opt_out')
    assert.equal(step1Fail.errorCode, 'LEAD_NOT_FOUND')
    assert.equal(step1Fail.retryable, false)
    assert.equal(callCount, 1)

    // 2. CAS conflict exhausts bounded retries without claiming success
    let casAttempts = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.includes('/rest/v1/leads?')) {
        return new Response(
          JSON.stringify([{
            id: 'lead-cas',
            email_normalized: 'cas@example.com',
            updated_at: '2026-12-22T08:00:00.000000+00:00',
            communication_preferences: { whatsapp_consent: true },
          }]),
          { status: 200 }
        )
      }
      if (method === 'PATCH' && url.includes('updated_at=eq.')) {
        casAttempts += 1
        return new Response(JSON.stringify([]), { status: 200 })
      }
      return new Response(JSON.stringify([]), { status: 200 })
    }) as typeof fetch

    const casFail = await persistOptOut(liveEnv, {
      workspaceId: wsA,
      leadId: 'lead-cas',
      scope: 'whatsapp',
      maxCasAttempts: 2,
    })
    assert.equal(casFail.success, false)
    assert.equal(casFail.failedStep, 'communication_preferences')
    assert.equal(casFail.errorCode, 'CAS_CONFLICT')
    assert.equal(casFail.retryable, true)
    assert.equal(casAttempts, 2)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Demo mode — idempotent global/channel suppression, action cancellation, and workspace isolation', async () => {
  const leadA: Record<string, any> = {
    id: 'demo-lead-a',
    workspace_id: wsA,
    email: 'a@example.com',
    phone: '+1 (555) 111-2222',
    communication_preferences: { email_consent: true, whatsapp_consent: true, keep: 'yes' },
  }
  const leadB: Record<string, any> = {
    id: 'demo-lead-b',
    workspace_id: wsB,
    email: 'b@example.com',
    phone: '+1 (555) 333-4444',
    communication_preferences: { email_consent: true, whatsapp_consent: true },
  }
  const suppressions: any[] = []
  const emailSuppressions: any[] = []
  const scheduledActions: ScheduledActionRecord[] = [
    {
      id: 'sa-1',
      workspace_id: wsA,
      entity_type: 'lead',
      entity_id: 'demo-lead-a',
      action_type: 'email_dispatch',
      run_at: new Date().toISOString(),
      state: 'pending',
      attempts: 0,
      max_attempts: 5,
      idempotency_key: 'k1',
      payload: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    {
      id: 'sa-2',
      workspace_id: wsA,
      entity_type: 'lead',
      entity_id: 'demo-lead-a',
      action_type: 'whatsapp_dispatch',
      run_at: new Date().toISOString(),
      state: 'pending',
      attempts: 0,
      max_attempts: 5,
      idempotency_key: 'k2',
      payload: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  ]

  const stores = {
    memoryLeads: [leadA, leadB],
    memorySuppressions: suppressions,
    memoryEmailSuppressions: emailSuppressions,
    memoryScheduledActions: scheduledActions,
  }

  // Cross-workspace mismatch rejected
  const mismatch = await persistOptOut(demoEnv, {
    workspaceId: wsB,
    leadId: 'demo-lead-a',
    scope: 'global',
    demoStores: stores,
  })
  assert.equal(mismatch.success, false)
  assert.equal(mismatch.errorCode, 'LEAD_NOT_FOUND')

  // Email opt-out only cancels email action and leaves whatsapp_consent true
  const em1 = await persistOptOut(demoEnv, {
    workspaceId: wsA,
    leadId: 'demo-lead-a',
    scope: 'email',
    demoStores: stores,
  })
  assert.equal(em1.success, true)
  assert.equal(leadA.opt_out, undefined)
  assert.equal(leadA.communication_preferences.email_consent, false)
  assert.equal(leadA.communication_preferences.whatsapp_consent, true)
  assert.equal(leadA.communication_preferences.keep, 'yes')
  assert.equal(scheduledActions[0].state, 'cancelled')
  assert.equal(scheduledActions[1].state, 'pending')

  // Repeated call is idempotent
  await persistOptOut(demoEnv, {
    workspaceId: wsA,
    leadId: 'demo-lead-a',
    scope: 'email',
    demoStores: stores,
  })
  assert.equal(suppressions.filter((s) => s.channel === 'email').length, 1)
  assert.equal(emailSuppressions.length, 1)

  // Global opt-out sets opt_out=true and cancels remaining whatsapp action; leadB untouched
  const gl = await persistOptOut(demoEnv, {
    workspaceId: wsA,
    leadId: 'demo-lead-a',
    scope: 'global',
    demoStores: stores,
  })
  assert.equal(gl.success, true)
  assert.equal(leadA.opt_out, true)
  assert.equal(leadA.communication_preferences.opted_out, true)
  assert.equal(scheduledActions[1].state, 'cancelled')
  assert.equal(leadB.opt_out, undefined)
  assert.equal(leadB.communication_preferences.email_consent, true)
})

test('Phase 2.1 — suppression persistence failure reports partial failure accurately', async () => {
  const origFetch = globalThis.fetch
  const upsertUrls: string[] = []

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (method === 'PATCH' && url.includes('/rest/v1/leads?') && !url.includes('updated_at=eq.')) {
      return new Response(JSON.stringify([{ id: 'lead-sup-fail' }]), { status: 200 })
    }
    if (method === 'GET' && url.includes('/rest/v1/leads?')) {
      return new Response(
        JSON.stringify([{
          id: 'lead-sup-fail',
          email_normalized: 'supfail@example.com',
          opt_out: true,
          updated_at: '2026-12-22T08:00:00.000000+00:00',
          communication_preferences: { email_consent: true },
        }]),
        { status: 200 }
      )
    }
    if (method === 'PATCH' && url.includes('updated_at=eq.')) {
      return new Response(JSON.stringify([{ id: 'lead-sup-fail' }]), { status: 200 })
    }
    if (method === 'POST' && url.includes('/rest/v1/suppression_list')) {
      upsertUrls.push(url)
      return new Response(JSON.stringify({ message: 'db down' }), { status: 500 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const res = await persistOptOut(liveEnv, {
      workspaceId: wsA,
      leadId: 'lead-sup-fail',
      scope: 'global',
      maxTransientRetries: 0,
    })
    assert.equal(res.success, false)
    assert.deepEqual(res.completedSteps, ['lead_opt_out', 'communication_preferences'])
    assert.equal(res.failedStep, 'suppression')
    assert.equal(res.retryable, true)
    assert.ok(upsertUrls[0].includes('on_conflict=workspace_id,channel,contact_identifier'))
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Phase 2.1 — scheduled-action cancellation failure is surfaced as partial failure', async () => {
  const origFetch = globalThis.fetch
  let emailUpsertUrl = ''

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (method === 'GET' && url.includes('/rest/v1/leads?')) {
      return new Response(
        JSON.stringify([{
          id: 'lead-cancel-fail',
          email_normalized: 'cf@example.com',
          opt_out: false,
          updated_at: '2026-12-22T08:00:00.000000+00:00',
          communication_preferences: { email_consent: true },
        }]),
        { status: 200 }
      )
    }
    if (method === 'PATCH' && url.includes('updated_at=eq.')) {
      return new Response(JSON.stringify([{ id: 'lead-cancel-fail' }]), { status: 200 })
    }
    if (method === 'POST' && url.includes('/rest/v1/suppression_list')) {
      return new Response(null, { status: 201 })
    }
    if (method === 'POST' && url.includes('/rest/v1/email_suppressions')) {
      emailUpsertUrl = url
      return new Response(null, { status: 201 })
    }
    if (method === 'GET' && url.includes('/rest/v1/scheduled_actions?')) {
      return new Response(JSON.stringify({ message: 'temporary error' }), { status: 500 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const res = await persistOptOut(liveEnv, {
      workspaceId: wsA,
      leadId: 'lead-cancel-fail',
      scope: 'email',
      maxTransientRetries: 0,
    })
    assert.equal(res.success, false)
    assert.deepEqual(res.completedSteps, ['communication_preferences', 'suppression'])
    assert.equal(res.failedStep, 'cancel_scheduled_actions')
    assert.equal(res.retryable, true)
    assert.ok(emailUpsertUrl.includes('on_conflict=workspace_id,email_normalized'))
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Phase 2.1 — transient DB failure retries once and succeeds, preserving existing global opt_out', async () => {
  const origFetch = globalThis.fetch
  let patchAttempts = 0
  let globalFlagPatched = false

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (method === 'PATCH' && url.includes('/rest/v1/leads?') && !url.includes('updated_at=eq.')) {
      globalFlagPatched = true
      return new Response(JSON.stringify([{ id: 'lead-tr' }]), { status: 200 })
    }
    if (method === 'GET' && url.includes('/rest/v1/leads?')) {
      return new Response(
        JSON.stringify([{
          id: 'lead-tr',
          email_normalized: 'tr@example.com',
          opt_out: true,
          updated_at: '2026-12-22T08:00:00.000000+00:00',
          communication_preferences: { email_consent: true, whatsapp_consent: true },
        }]),
        { status: 200 }
      )
    }
    if (method === 'PATCH' && url.includes('updated_at=eq.')) {
      patchAttempts += 1
      if (patchAttempts === 1) {
        return new Response(JSON.stringify({ message: '503 temp' }), { status: 503 })
      }
      return new Response(JSON.stringify([{ id: 'lead-tr' }]), { status: 200 })
    }
    if (method === 'POST' && (url.includes('/rest/v1/suppression_list') || url.includes('/rest/v1/email_suppressions'))) {
      return new Response(null, { status: 201 })
    }
    if (method === 'GET' && url.includes('/rest/v1/scheduled_actions?')) {
      return new Response(JSON.stringify([]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const res = await persistOptOut(liveEnv, {
      workspaceId: wsA,
      leadId: 'lead-tr',
      scope: 'email',
      maxTransientRetries: 1,
    })
    assert.equal(res.success, true)
    assert.equal(patchAttempts, 2)
    assert.equal(globalFlagPatched, false, 'Channel-specific opt-out must never touch leads.opt_out')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Phase 2.1 — partial-write recovery retry completes remaining steps idempotently', async () => {
  const lead: Record<string, any> = {
    id: 'demo-recover',
    workspace_id: wsA,
    email: 'recover@example.com',
    opt_out: true,
    communication_preferences: { email_consent: true, whatsapp_consent: true, opted_out: true },
  }
  const suppressions: any[] = []
  const emailSuppressions: any[] = []
  const scheduledActions: ScheduledActionRecord[] = [
    {
      id: 'sa-rec-1',
      workspace_id: wsA,
      entity_type: 'lead',
      entity_id: 'demo-recover',
      action_type: 'email_dispatch',
      run_at: new Date().toISOString(),
      state: 'pending',
      attempts: 0,
      max_attempts: 5,
      idempotency_key: 'rec-1',
      payload: {},
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  ]
  const stores = {
    memoryLeads: [lead],
    memorySuppressions: suppressions,
    memoryEmailSuppressions: emailSuppressions,
    memoryScheduledActions: scheduledActions,
  }

  // First retry completes email suppression and cancels action without weakening opt_out=true
  const r1 = await persistOptOut(demoEnv, {
    workspaceId: wsA,
    leadId: 'demo-recover',
    scope: 'email',
    demoStores: stores,
  })
  assert.equal(r1.success, true)
  assert.equal(lead.opt_out, true)
  assert.equal(lead.communication_preferences.opted_out, true)
  assert.equal(lead.communication_preferences.email_consent, false)
  assert.equal(scheduledActions[0].state, 'cancelled')
  assert.equal(suppressions.length, 1)

  // Second retry does not duplicate suppression records
  const r2 = await persistOptOut(demoEnv, {
    workspaceId: wsA,
    leadId: 'demo-recover',
    scope: 'email',
    demoStores: stores,
  })
  assert.equal(r2.success, true)
  assert.equal(suppressions.length, 1)
  assert.equal(emailSuppressions.length, 1)
})
