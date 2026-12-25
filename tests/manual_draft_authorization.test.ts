import test from 'node:test'
import assert from 'node:assert/strict'
import app from '../worker/src/app.ts'
import { memorySuppressions } from '../worker/src/platform-routes.ts'
import { memoryEmailSuppressions } from '../worker/src/email-channel.ts'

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

let ipCounter = 1
const nextIpHeaders = (base: Record<string, string>) => ({
  ...base,
  'X-Forwarded-For': `10.99.0.${ipCounter++}`,
})

test('Manual Drafts (demo) — eligible lead generates drafts, cross-workspace is blocked, and no outbound sends occur', async () => {
  // Eligible seeded lead in wsA
  const replyRes = await app.request(
    '/api/v1/leads/lead-re-1/reply-draft',
    { method: 'POST', headers: nextIpHeaders(clientHeaders) },
    demoEnv
  )
  assert.equal(replyRes.status, 201)
  const replyBody = (await replyRes.json()) as { data: { sent: boolean; body: string } }
  assert.equal(replyBody.data.sent, false)
  assert.ok(replyBody.data.body.length > 0)

  const convRes = await app.request(
    '/api/v1/leads/lead-re-1/conversation/ai-reply',
    { method: 'POST', headers: nextIpHeaders(clientHeaders) },
    demoEnv
  )
  assert.equal(convRes.status, 201)
  const convBody = (await convRes.json()) as { data: { review_state: string; content: string } }
  assert.equal(convBody.data.review_state, 'draft')
  assert.ok(convBody.data.content.length > 0)

  // Cross-workspace access (Apex trying to draft for Prestige's lead)
  const crossReply = await app.request(
    '/api/v1/leads/lead-re-1/reply-draft',
    { method: 'POST', headers: nextIpHeaders(apexHeaders) },
    demoEnv
  )
  assert.equal(crossReply.status, 404)

  const crossConv = await app.request(
    '/api/v1/leads/lead-re-1/conversation/ai-reply',
    { method: 'POST', headers: nextIpHeaders(apexHeaders) },
    demoEnv
  )
  assert.equal(crossConv.status, 404)
})

test('Manual Drafts (demo) — blocks suppressed email/phone and missing consent', async () => {
  // Create a fresh lead via API, then revoke email consent via missed-call or lead update
  const noConsentCreate = await app.request(
    '/api/v1/webhooks/telephony/missed-call',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspace_id: wsA,
        caller_number: '+15559990001',
        caller_name: 'NoConsent Draft',
      }),
    },
    demoEnv
  )
  assert.equal(noConsentCreate.status, 202)
  const noConsentLeadId = ((await noConsentCreate.json()) as { data: { lead_id: string } }).data.lead_id

  const blockedReply = await app.request(
    `/api/v1/leads/${noConsentLeadId}/reply-draft`,
    { method: 'POST', headers: nextIpHeaders(clientHeaders) },
    demoEnv
  )
  assert.equal(blockedReply.status, 409)
  const blockedReplyBody = (await blockedReply.json()) as { error: { code: string } }
  assert.equal(blockedReplyBody.error.code, 'MISSING_CHANNEL_CONSENT')

  // Create a fresh lead with consent = true, then add email suppression
  const supCreate = await app.request(
    '/api/v1/leads',
    {
      method: 'POST',
      headers: clientHeaders,
      body: JSON.stringify({
        name: 'Suppressed Draft',
        email: 'sup-draft@example.com',
        phone: '+15559990002',
        service: 'Villa',
      }),
    },
    demoEnv
  )
  assert.equal(supCreate.status, 201)
  const supLead = (await supCreate.json()) as { data: { id: string } }

  memoryEmailSuppressions.push({
    id: `sup-draft-${Date.now()}`,
    workspace_id: wsA,
    email_normalized: 'sup-draft@example.com',
    reason: 'complaint',
    source: 'provider_webhook',
    created_at: new Date().toISOString(),
  })

  const supReply = await app.request(
    `/api/v1/leads/${supLead.data.id}/reply-draft`,
    { method: 'POST', headers: nextIpHeaders(clientHeaders) },
    demoEnv
  )
  assert.equal(supReply.status, 409)
  const supReplyBody = (await supReply.json()) as { error: { code: string } }
  assert.equal(supReplyBody.error.code, 'SUPPRESSED')

  // Add phone suppression in shared memorySuppressions -> blocks conversation/ai-reply
  memorySuppressions.push({
    workspace_id: wsA,
    channel: 'whatsapp',
    contact_identifier: '+15559990002',
    reason: 'manual_opt_out',
    suppressed_at: new Date().toISOString(),
  })
  const supConv = await app.request(
    `/api/v1/leads/${supLead.data.id}/conversation/ai-reply`,
    { method: 'POST', headers: nextIpHeaders(clientHeaders) },
    demoEnv
  )
  assert.equal(supConv.status, 409)
  const supConvBody = (await supConv.json()) as { error: { code: string } }
  assert.equal(supConvBody.error.code, 'SUPPRESSED')
})

test('Manual Drafts (live mock) — enforces opt_out, prefs.opted_out, suppression, fail-closed error, and zero outbound sends', async () => {
  const origFetch = globalThis.fetch
  const liveEnv = {
    APP_ORIGIN: 'http://localhost:5173',
    DEMO_MODE: 'false',
    SUPABASE_URL: 'https://mock-proj.supabase.co',
    SUPABASE_ANON_KEY: 'mock-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
    AI_API_KEY: 'mock-key',
    AI_PROVIDER_CODE: 'openai-compatible',
    AI_API_URL: 'https://mock-ai.local/v1',
  }

  let currentLead: Record<string, unknown> = {}
  let suppressionRows: Array<{ id: string }> = []
  let failSuppressionQuery = false
  let convStatus = 'open'
  let outboundCalls = 0

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('api.resend.com') || url.includes('graph.facebook.com')) {
      outboundCalls += 1
      throw new Error('SECURITY VIOLATION: draft endpoint attempted outbound provider call!')
    }
    if (url.includes('/rest/v1/rpc/check_rate_limit')) {
      return new Response(
        JSON.stringify({ allowed: true, limit: 30, remaining: 29, reset_at: Math.floor(Date.now() / 1000) + 60, retry_after_seconds: 0 }),
        { status: 200 }
      )
    }
    if (url.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'user-1', email: 'owner@test.com' }), { status: 200 })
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
      return new Response(JSON.stringify([{ permission_code: 'leads.manage' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/workspace_modules') || url.includes('/rest/v1/workspace_entitlements')) {
      return new Response(JSON.stringify([{ module_code: 'ai_funnel', enabled: true, status: 'active' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/leads?')) {
      return new Response(JSON.stringify([currentLead]), { status: 200 })
    }
    if (url.includes('/rest/v1/conversations?')) {
      return new Response(JSON.stringify([{ id: 'conv-live-1', status: convStatus, channel: 'email' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/suppression_list?') || url.includes('/rest/v1/email_suppressions?')) {
      if (failSuppressionQuery) {
        return new Response(JSON.stringify({ message: 'db unavailable' }), { status: 500 })
      }
      return new Response(JSON.stringify(suppressionRows), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const headers = { Authorization: 'Bearer live-token', 'Content-Type': 'application/json' }

    // 1. leads.opt_out = true -> blocked on BOTH endpoints
    currentLead = {
      id: 'lead-1',
      name: 'OptOut Col',
      email_normalized: 'col@example.com',
      opt_out: true,
      stage: 'NEW',
      communication_preferences: { email_consent: true, opted_out: false },
    }
    for (const path of ['/api/v1/leads/lead-1/reply-draft', '/api/v1/leads/lead-1/conversation/ai-reply']) {
      const res = await app.request(path, { method: 'POST', headers: nextIpHeaders(headers) }, liveEnv)
      assert.equal(res.status, 409, `${path} must block opt_out=true`)
      const body = (await res.json()) as { error: { code: string } }
      assert.equal(body.error.code, 'OPTED_OUT')
    }

    // 2. communication_preferences.opted_out = true -> blocked on BOTH endpoints
    currentLead = {
      id: 'lead-2',
      name: 'OptOut Pref',
      email_normalized: 'pref@example.com',
      opt_out: false,
      stage: 'NEW',
      communication_preferences: { email_consent: true, opted_out: true },
    }
    for (const path of ['/api/v1/leads/lead-2/reply-draft', '/api/v1/leads/lead-2/conversation/ai-reply']) {
      const res = await app.request(path, { method: 'POST', headers: nextIpHeaders(headers) }, liveEnv)
      assert.equal(res.status, 409, `${path} must block prefs.opted_out=true`)
      const body = (await res.json()) as { error: { code: string } }
      assert.equal(body.error.code, 'OPTED_OUT')
    }

    // 3. Suppressed -> blocked
    currentLead = {
      id: 'lead-3',
      name: 'Suppressed Live',
      email_normalized: 'sup@example.com',
      opt_out: false,
      stage: 'NEW',
      communication_preferences: { email_consent: true },
    }
    suppressionRows = [{ id: 'sup-1' }]
    const supRes = await app.request('/api/v1/leads/lead-3/reply-draft', { method: 'POST', headers: nextIpHeaders(headers) }, liveEnv)
    assert.equal(supRes.status, 409)
    assert.equal(((await supRes.json()) as { error: { code: string } }).error.code, 'SUPPRESSED')

    // 4. Fail-closed when suppression check errors
    suppressionRows = []
    failSuppressionQuery = true
    const failClosedRes = await app.request('/api/v1/leads/lead-3/reply-draft', { method: 'POST', headers: nextIpHeaders(headers) }, liveEnv)
    assert.equal(failClosedRes.status, 409)
    assert.equal(((await failClosedRes.json()) as { error: { code: string } }).error.code, 'SUPPRESSION_CHECK_FAILED')

    // 5. Missing email consent -> blocked
    failSuppressionQuery = false
    currentLead = {
      id: 'lead-4',
      name: 'NoConsent Live',
      email_normalized: 'nc@example.com',
      opt_out: false,
      stage: 'NEW',
      communication_preferences: { email_consent: false },
    }
    const ncRes = await app.request('/api/v1/leads/lead-4/reply-draft', { method: 'POST', headers: nextIpHeaders(headers) }, liveEnv)
    assert.equal(ncRes.status, 409)
    assert.equal(((await ncRes.json()) as { error: { code: string } }).error.code, 'MISSING_CHANNEL_CONSENT')

    assert.equal(outboundCalls, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})
