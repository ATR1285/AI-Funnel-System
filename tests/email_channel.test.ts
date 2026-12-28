import assert from 'node:assert/strict'
import { createEmailUnsubscribeToken, dispatchWorkspaceEmail, memoryEmailSuppressions } from '../worker/src/email-channel.ts'
import { memorySuppressions } from '../worker/src/platform-routes.ts'
import test from 'node:test'
import app from '../worker/src/app.ts'

const DEMO_ENV = { DEMO_MODE: 'true' }
const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001'
const CLIENT_HEADERS = {
  authorization: 'Bearer buildicy-session-client-token',
  'content-type': 'application/json',
}

test('Manual email checks stored recipient consent and fails closed on ambiguous or unverifiable records', async (t) => {
  const env = {
    DEMO_MODE: 'false', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'test', RESEND_API_KEY: 'test', RESEND_FROM_EMAIL: 'sender@example.org',
  }
  const input = { to_email: 'Buyer@Example.org', subject: 'Test', body_text: 'Hello' }
  const allowed = { id: 'lead', communication_preferences: { email_consent: true } }
  let leads: unknown[] = []
  let suppressionFailure = false
  let providerCalls = 0
  t.mock.method(globalThis, 'fetch', async (target: RequestInfo | URL) => {
    const url = new URL(String(target))
    if (url.hostname === 'api.resend.com') providerCalls++
    if (url.pathname === '/rest/v1/email_suppressions' && suppressionFailure) {
      return Response.json({ message: 'Suppression check unavailable' }, { status: 503 })
    }
    if (url.pathname === '/rest/v1/leads') {
      assert.equal(url.searchParams.get('workspace_id'), 'eq.' + WORKSPACE_ID)
      assert.equal(url.searchParams.get('email_normalized'), 'eq.buyer@example.org')
      return Response.json(leads)
    }
    return Response.json([])
  })
  const send = () => dispatchWorkspaceEmail({ env, workspaceId: WORKSPACE_ID, input })
  for (leads of [[], [allowed, { id: 'duplicate' }], [{ id: 'lead', communication_preferences: { whatsapp_consent: true } }]]) {
    await assert.rejects(send, { code: 'MISSING_CHANNEL_CONSENT' })
  }
  leads = [{ ...allowed, opt_out: true }]
  await assert.rejects(send, { code: 'EMAIL_SUPPRESSED' })
  leads = [allowed]
  suppressionFailure = true
  await assert.rejects(send, { status: 503 })
  assert.equal(providerCalls, 0)
})

test('Email Channel: Config, Templates, Inbound-to-Lead, Outbound, Bounce, and Suppression', async () => {
  // 1. Core config accessible without any premium entitlement
  const putCfg = await app.request(
    '/api/v1/email-channel/config',
    {
      method: 'PUT',
      headers: CLIENT_HEADERS,
      body: JSON.stringify({
        provider: 'resend',
        sender_name: 'Prestige Realty Desk',
        sender_email: 'concierge@prestigerealty.test',
        reply_to_email: 'replies@prestigerealty.test',
        inbound_address: 'intake@prestigerealty.test',
        signature_text: 'Warm regards,\nPrestige Realty',
        auto_reply_enabled: true,
        ai_personalisation_enabled: true,
      }),
    },
    DEMO_ENV
  )
  assert.equal(putCfg.status, 200)

  // 2. Templates create & list
  const tplRes = await app.request(
    '/api/v1/email-channel/templates',
    {
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: JSON.stringify({
        name: 'Welcome Villa Follow-up',
        category: 'welcome',
        subject_template: 'Thank you for your enquiry',
        body_template: 'We received your enquiry and will share options shortly.',
      }),
    },
    DEMO_ENV
  )
  assert.equal(tplRes.status, 201)

  // 3. Inbound email creates lead + persists inbound message + deduplicates repeated message_id
  const msgId = `msg-in-${Date.now()}`
  const inboundPayload = {
    workspace_id: WORKSPACE_ID,
    from_email: `prospect-${Date.now()}@example.com`,
    from_name: 'Priya Nair',
    to_email: 'intake@prestigerealty.test',
    subject: 'Luxury Villa Enquiry in Coimbatore',
    text: 'Looking for a 4BHK villa in Coimbatore with a 1.5Cr budget within 30 days.',
    message_id: msgId,
  }
  const in1 = await app.request(
    '/api/v1/webhooks/email/inbound',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inboundPayload) },
    DEMO_ENV
  )
  assert.equal(in1.status, 201)
  const in1Json = (await in1.json()) as { data: { deduplicated: boolean; lead_id: string } }
  assert.equal(in1Json.data.deduplicated, false)
  assert.ok(in1Json.data.lead_id)

  const inDup = await app.request(
    '/api/v1/webhooks/email/inbound',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(inboundPayload) },
    DEMO_ENV
  )
  assert.equal(inDup.status, 200)
  const inDupJson = (await inDup.json()) as { data: { deduplicated: boolean } }
  assert.equal(inDupJson.data.deduplicated, true)

  // Inbound email opt-outs are persisted before a message is acknowledged.
  const optOutEmail = `optout-${Date.now()}@example.com`
  const optOutMessageId = `msg-optout-${Date.now()}`
  const optOutInboundRes = await app.request(
    '/api/v1/webhooks/email/inbound',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        workspace_id: WORKSPACE_ID,
        from_email: optOutEmail,
        from_name: 'Opt Out Prospect',
        to_email: 'intake@prestigerealty.test',
        subject: 'Preference',
        text: 'Please stop emailing me.',
        message_id: optOutMessageId,
      }),
    },
    DEMO_ENV
  )
  assert.equal(optOutInboundRes.status, 201)
  const optOutInbound = await optOutInboundRes.json() as { data: { lead_id: string } }
  assert.ok(memoryEmailSuppressions.some(item =>
    item.workspace_id === WORKSPACE_ID &&
    item.email_normalized === optOutEmail &&
    item.source === 'email_inbound'
  ))

  // Lead-authored conversation opt-outs persist a global suppression; staff messages do not.
  const conversationOptOutRes = await app.request(
    `/api/v1/leads/${optOutInbound.data.lead_id}/conversation/messages`,
    {
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: JSON.stringify({
        sender_type: 'lead',
        content: 'Please stop contacting me.',
        review_state: 'approved',
      }),
    },
    DEMO_ENV
  )
  assert.equal(conversationOptOutRes.status, 201)
  assert.ok(memorySuppressions.some(item =>
    item.workspace_id === WORKSPACE_ID &&
    item.channel === 'all' &&
    item.contact_identifier === optOutEmail
  ))

  // 4. Outbound email dispatch + idempotency + bounce webhook -> suppression
  const outIdem = `out-idem-${Date.now()}`
  const targetEmail = 'marcus.vance@vancerealty.com' // Demo lead with explicit email consent
  for (const recipient of [
    { to_email: inboundPayload.from_email },
    { to_email: 'unknown@example.com', lead_id: 'lead-re-1' },
    { to_email: targetEmail, lead_id: in1Json.data.lead_id },
  ]) {
    const denied = await app.request('/api/v1/email-channel/send', {
      method: 'POST', headers: CLIENT_HEADERS,
      body: JSON.stringify({ ...recipient, subject: 'Test', body_text: 'Test', skip_consent_check: true, email_consent: true }),
    }, DEMO_ENV)
    assert.equal(denied.status, 409)
    assert.equal((await denied.json() as { error: { code: string } }).error.code, 'MISSING_CHANNEL_CONSENT')
  }
  const outRes = await app.request(
    '/api/v1/email-channel/send',
    {
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: JSON.stringify({
        to_email: targetEmail,
        subject: 'Your Private Villa Consultation',
        body_text: 'Hi there, here are our available slots for your Coimbatore villa tour.',
        idempotency_key: outIdem,
      }),
    },
    DEMO_ENV
  )
  assert.equal(outRes.status, 201)
  const outJson = (await outRes.json()) as { data: { provider_message_id: string } }

  // Duplicate outbound with same idempotency_key returns 200 deduplicated
  const outDup = await app.request(
    '/api/v1/email-channel/send',
    {
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: JSON.stringify({
        to_email: targetEmail,
        subject: 'Your Private Villa Consultation',
        body_text: 'Duplicate attempt',
        idempotency_key: outIdem,
      }),
    },
    DEMO_ENV
  )
  assert.equal(outDup.status, 200)

  // Provider bounce webhook marks bounced and adds to suppression list
  const bounceRes = await app.request(
    '/api/v1/webhooks/email/events',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'email.bounced',
        data: { email_id: outJson.data.provider_message_id, reason: '550 5.1.1 User unknown' },
      }),
    },
    DEMO_ENV
  )
  assert.equal(bounceRes.status, 200)

  // Subsequent send to bounced/suppressed address is blocked (409 EMAIL_SUPPRESSED)
  const blockedSend = await app.request(
    '/api/v1/email-channel/send',
    {
      method: 'POST',
      headers: CLIENT_HEADERS,
      body: JSON.stringify({
        to_email: targetEmail,
        subject: 'Should be blocked',
        body_text: 'This should not send.',
      }),
    },
    DEMO_ENV
  )
  assert.equal(blockedSend.status, 409)
  assert.equal((await blockedSend.json() as { error: { code: string } }).error.code, 'EMAIL_SUPPRESSED')

  // 5. Public 1-click unsubscribe requires a valid signed token
  const unsubEmail = `unsub-${Date.now()}@example.com`
  const missingTokenRes = await app.request(
    `/api/v1/public/email/unsubscribe?workspace_id=${WORKSPACE_ID}&email=${encodeURIComponent(unsubEmail)}`,
    {},
    DEMO_ENV
  )
  assert.equal(missingTokenRes.status, 403)

  const tamperedTokenRes = await app.request(
    `/api/v1/public/email/unsubscribe?workspace_id=${WORKSPACE_ID}&email=${encodeURIComponent(unsubEmail)}&token=invalid-signature`,
    {},
    DEMO_ENV
  )
  assert.equal(tamperedTokenRes.status, 403)

  const validToken = createEmailUnsubscribeToken(DEMO_ENV, WORKSPACE_ID, unsubEmail)
  assert.ok(validToken)
  const crossEmailRes = await app.request(
    `/api/v1/public/email/unsubscribe?workspace_id=${WORKSPACE_ID}&email=${encodeURIComponent('other-' + unsubEmail)}&token=${encodeURIComponent(validToken)}`,
    {},
    DEMO_ENV
  )
  assert.equal(crossEmailRes.status, 403)

  const unsubRes = await app.request(
    `/api/v1/public/email/unsubscribe?workspace_id=${WORKSPACE_ID}&email=${encodeURIComponent(unsubEmail)}&token=${encodeURIComponent(validToken)}`,
    {},
    DEMO_ENV
  )
  assert.equal(unsubRes.status, 200)

  // 6. Metrics endpoint returns counts
  const metricsRes = await app.request('/api/v1/email-channel/metrics', { headers: CLIENT_HEADERS }, DEMO_ENV)
  assert.equal(metricsRes.status, 200)
})
