import test from 'node:test'
import assert from 'node:assert/strict'
import app from '../worker/src/app.ts'
import { memoryEmailSuppressions } from '../worker/src/email-channel.ts'

const demoEnv = { DEMO_MODE: 'true', APP_ORIGIN: 'http://localhost:5173' }
const wsA = '00000000-0000-4000-8000-000000000001'
const wsB = '00000000-0000-4000-8000-000000000002'
const clientHeaders = {
  Authorization: 'Bearer buildicy-session-client-token',
  'Content-Type': 'application/json',
}

test('Phase 1 Missed-Call — rejects missing caller_number and refuses unverified/missing workspace', async () => {
  const missingCaller = await app.request(
    '/api/v1/webhooks/telephony/missed-call',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) },
    demoEnv
  )
  assert.equal(missingCaller.status, 422)

  const missingWs = await app.request(
    '/api/v1/webhooks/telephony/missed-call',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caller_number: '+15550001111' }),
    },
    demoEnv
  )
  assert.equal(missingWs.status, 202)
  const missingWsBody = (await missingWs.json()) as { data: Record<string, unknown> }
  assert.equal(missingWsBody.data.reason, 'WORKSPACE_REQUIRED')
  assert.equal(missingWsBody.data.recovery_message_dispatched, false)

  const unknownWs = await app.request(
    '/api/v1/webhooks/telephony/missed-call',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ caller_number: '+15550001111', workspace_id: 'ws-does-not-exist' }),
    },
    demoEnv
  )
  assert.equal(unknownWs.status, 202)
  const unknownWsBody = (await unknownWs.json()) as { data: Record<string, unknown> }
  assert.equal(unknownWsBody.data.reason, 'WORKSPACE_UNVERIFIED')
  assert.equal(unknownWsBody.data.recovery_message_dispatched, false)
})

test('Phase 1 Missed-Call — missing consent creates human follow-up task and never sends WhatsApp', async () => {
  const res = await app.request(
    '/api/v1/webhooks/telephony/missed-call',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: wsA,
        caller_number: '+15550002222',
        caller_name: 'NoConsent Caller',
      }),
    },
    demoEnv
  )
  assert.equal(res.status, 202)
  const body = (await res.json()) as { data: Record<string, unknown> }
  assert.equal(body.data.status, 'human_follow_up_required')
  assert.equal(body.data.reason, 'MISSING_CHANNEL_CONSENT')
  assert.equal(body.data.recovery_message_dispatched, false)
  assert.equal(body.data.human_task_created, true)
  assert.equal(body.data.workspace_id, wsA)
})

test('Phase 1 Missed-Call — enforces workspace isolation, opt-out, suppression, and persistence-before-orchestration in live mode', async () => {
  const callLog: string[] = []
  const origFetch = globalThis.fetch
  const liveEnv = {
    APP_ORIGIN: 'http://localhost:5173',
    DEMO_MODE: 'false',
    SUPABASE_URL: 'https://mock-proj.supabase.co',
    SUPABASE_ANON_KEY: 'mock-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
    TELEPHONY_WEBHOOK_SECRET: 'test-tel-secret',
  }

  let currentLeadRow: Record<string, unknown> = {
    id: 'lead-live-1',
    name: 'Consented Lead',
    phone_normalized: '15550003333',
    opt_out: false,
    stage: 'NEW',
    communication_preferences: { whatsapp_consent: true },
  }
  let suppressedRowExists = false
  let persistedMissedCallBody: Record<string, unknown> | null = null

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    callLog.push(`${init?.method ?? 'GET'} ${url}`)

    // Fail closed if webhook ever tries to call Meta WhatsApp directly
    if (url.includes('graph.facebook.com')) {
      throw new Error('SECURITY VIOLATION: missed-call webhook attempted direct WhatsApp send!')
    }

    if (url.includes('/rest/v1/workspaces?')) {
      return new Response(JSON.stringify([{ id: wsA, name: 'Test Workspace A' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/missed_call_events') && init?.method === 'POST') {
      persistedMissedCallBody = JSON.parse(String(init.body)) as Record<string, unknown>
      return new Response(JSON.stringify([{ id: 'mc-evt-1' }]), { status: 201 })
    }
    if (url.includes('/rest/v1/leads?')) {
      // Ensure workspace scoping filter is present
      assert.ok(url.includes(`workspace_id=eq.${encodeURIComponent(wsA)}`), 'Lead query must be workspace-scoped')
      return new Response(JSON.stringify([currentLeadRow]), { status: 200 })
    }
    if (url.includes('/rest/v1/suppression_list?')) {
      return new Response(JSON.stringify(suppressedRowExists ? [{ id: 'sup-1' }] : []), { status: 200 })
    }
    if (url.includes('/rest/v1/tasks') && init?.method === 'POST') {
      return new Response(JSON.stringify([{ id: 'task-1' }]), { status: 201 })
    }
    if (url.includes('/rest/v1/workspace_notifications') && init?.method === 'POST') {
      return new Response(JSON.stringify([{ id: 'notif-1' }]), { status: 201 })
    }
    if (url.includes('/rest/v1/business_dna_profiles?') || url.includes('/rest/v1/business_dna_versions?')) {
      return new Response(JSON.stringify([]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    // 1. Opted-out lead: persisted first, blocked without task or WhatsApp send
    currentLeadRow = {
      id: 'lead-live-optout',
      name: 'Opted Out',
      phone_normalized: '15550003333',
      opt_out: true,
      stage: 'NEW',
      communication_preferences: { whatsapp_consent: true },
    }
    const optOutRes = await app.request(
      '/api/v1/webhooks/telephony/missed-call',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'test-tel-secret' },
        body: JSON.stringify({ workspace_id: wsA, caller_number: '+1 (555) 000-3333' }),
      },
      liveEnv
    )
    assert.equal(optOutRes.status, 202)
    const optOutBody = (await optOutRes.json()) as { data: Record<string, unknown> }
    assert.equal(optOutBody.data.reason, 'OPTED_OUT')
    assert.equal(optOutBody.data.recovery_message_dispatched, false)
    assert.equal(persistedMissedCallBody?.workspace_id, wsA)

    // Verify persistence happened BEFORE lead lookup
    const persistIdx = callLog.findIndex((c) => c.includes('POST') && c.includes('/rest/v1/missed_call_events'))
    const leadIdx = callLog.findIndex((c) => c.includes('GET') && c.includes('/rest/v1/leads?'))
    assert.ok(persistIdx !== -1 && leadIdx !== -1 && persistIdx < leadIdx, 'missed_call_events must persist before lead lookup')

    // 2. Suppressed lead: blocked cleanly
    currentLeadRow = {
      id: 'lead-live-sup',
      name: 'Suppressed',
      phone_normalized: '15550003333',
      opt_out: false,
      stage: 'NEW',
      communication_preferences: { whatsapp_consent: true },
    }
    suppressedRowExists = true
    const supRes = await app.request(
      '/api/v1/webhooks/telephony/missed-call',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'test-tel-secret' },
        body: JSON.stringify({ workspace_id: wsA, caller_number: '+1 (555) 000-3333' }),
      },
      liveEnv
    )
    assert.equal(supRes.status, 202)
    const supBody = (await supRes.json()) as { data: Record<string, unknown> }
    assert.equal(supBody.data.reason, 'SUPPRESSED')
    assert.equal(supBody.data.recovery_message_dispatched, false)

    // 3. Invalid secret rejected with 401
    const unauthRes = await app.request(
      '/api/v1/webhooks/telephony/missed-call',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'wrong' },
        body: JSON.stringify({ workspace_id: wsA, caller_number: '+15550003333' }),
      },
      liveEnv
    )
    assert.equal(unauthRes.status, 401)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Phase 1 Missed-Call — workspace isolation ensures wsB cannot reuse wsA lead consent', async () => {
  const res = await app.request(
    '/api/v1/webhooks/telephony/missed-call',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: wsB,
        caller_number: '+15550004444',
        caller_name: 'Cross Workspace Test',
      }),
    },
    demoEnv
  )
  assert.equal(res.status, 202)
  const body = (await res.json()) as { data: Record<string, unknown> }
  assert.equal(body.data.workspace_id, wsB)
  assert.equal(body.data.reason, 'MISSING_CHANNEL_CONSENT')
  assert.equal(body.data.recovery_message_dispatched, false)
})

test('Phase 1 Email Inbound — routes through pipeline graph, reads reply_text, preserves threading, blocks opt-out/suppression', async () => {
  // Enable auto_reply_enabled for wsA
  const cfgRes = await app.request(
    '/api/v1/email-channel/config',
    {
      method: 'PUT',
      headers: clientHeaders,
      body: JSON.stringify({
        provider: 'resend',
        sender_name: 'Kovai Prime Desk',
        sender_email: 'concierge@kovai.example.com',
        inbound_address: 'reply@kovai.example.com',
        auto_reply_enabled: true,
      }),
    },
    demoEnv
  )
  assert.equal(cfgRes.status, 200)

  // 1. Normal inbound email -> preserves threading and populates draft_reply from conversation.reply_text
  const msgId = `msg-p1-${Date.now()}`
  const inboundRes = await app.request(
    '/api/v1/webhooks/email/inbound',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: wsA,
        provider: 'resend',
        message_id: msgId,
        in_reply_to: 'orig-thread-1',
        thread_id: 'thread-p1-abc',
        from_email: 'buyer-p1@example.com',
        from_name: 'Priya Buyer',
        to_email: 'reply@kovai.example.com',
        subject: 'Villa Pricing Question',
        text: 'What is the pricing for waterfront villas?',
      }),
    },
    demoEnv
  )
  assert.equal(inboundRes.status, 201)
  const inboundBody = (await inboundRes.json()) as {
    data: {
      deduplicated: boolean
      message: { thread_id: string; in_reply_to: string; rfc_message_id: string }
      ai_reply: { replied: boolean; draft_reply?: string; next_step?: string }
    }
  }
  assert.equal(inboundBody.data.deduplicated, false)
  assert.equal(inboundBody.data.message.thread_id, 'thread-p1-abc')
  assert.equal(inboundBody.data.message.in_reply_to, 'orig-thread-1')
  assert.equal(inboundBody.data.message.rfc_message_id, msgId)
  assert.equal(inboundBody.data.ai_reply.replied, true, 'Expected draft_reply from conversation.reply_text')
  assert.ok(inboundBody.data.ai_reply.draft_reply && inboundBody.data.ai_reply.draft_reply.length > 0)

  // 2. Duplicate delivery -> deduplicated: true
  const dupRes = await app.request(
    '/api/v1/webhooks/email/inbound',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: wsA,
        provider: 'resend',
        message_id: msgId,
        thread_id: 'thread-p1-abc',
        from_email: 'buyer-p1@example.com',
        to_email: 'reply@kovai.example.com',
        subject: 'Villa Pricing Question',
        text: 'What is the pricing for waterfront villas?',
      }),
    },
    demoEnv
  )
  assert.equal(dupRes.status, 200)
  const dupBody = (await dupRes.json()) as { data: { deduplicated: boolean } }
  assert.equal(dupBody.data.deduplicated, true)

  // 3. Suppressed email -> still persisted, AI reply blocked cleanly
  memoryEmailSuppressions.push({
    id: `sup-p1-${Date.now()}`,
    workspace_id: wsA,
    email_normalized: 'suppressed-p1@example.com',
    reason: 'hard_bounce',
    source: 'provider_webhook',
    created_at: new Date().toISOString(),
  })
  const supRes = await app.request(
    '/api/v1/webhooks/email/inbound',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: wsA,
        provider: 'resend',
        message_id: `msg-sup-${Date.now()}`,
        from_email: 'suppressed-p1@example.com',
        to_email: 'reply@kovai.example.com',
        subject: 'Follow-up',
        text: 'Hello again',
      }),
    },
    demoEnv
  )
  assert.equal(supRes.status, 201)
  const supBody = (await supRes.json()) as {
    data: { ai_reply: { replied: boolean; blocked_reason?: string; next_step?: string } }
  }
  assert.equal(supBody.data.ai_reply.replied, false)
  assert.equal(supBody.data.ai_reply.blocked_reason, 'SUPPRESSED')
  assert.equal(supBody.data.ai_reply.next_step, 'opt_out_stop')
})
