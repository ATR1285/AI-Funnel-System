import test from 'node:test'
import assert from 'node:assert/strict'
import { scrapeWebsiteContent } from '../worker/src/website-scraper.ts'
import { dispatchDueActions } from '../worker/src/dispatch.ts'
import { summarizeAgentInput } from '../worker/src/platform-routes.ts'

test('website scraper rejects unsafe URL classes before making a request', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => { calls += 1; throw new Error('unexpected fetch') }) as typeof fetch
  try {
    for (const url of [
      'file:///etc/passwd',
      'https://user:pass@example.com/',
      'http://127.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost/',
      'https://[::1]/',
      'https://[::ffff:7f00:1]/',
      'https://service.internal/',
    ]) {
      const result = await scrapeWebsiteContent(url)
      assert.equal(result.ok, false, url)
      assert.ok(result.error, url)
    }
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('website scraper manually follows and rejects unsafe redirects', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/internal' } })
  }) as typeof fetch
  try {
    const result = await scrapeWebsiteContent('https://93.184.216.34/')
    assert.equal(result.ok, false)
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('website scraper rejects an oversized response before consuming its body', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('oversized', {
    status: 200,
    headers: { 'content-type': 'text/html', 'content-length': '200001' },
  })) as typeof fetch
  try {
    const result = await scrapeWebsiteContent('https://93.184.216.34/')
    assert.equal(result.ok, false)
    assert.match(result.error ?? '', /size limit/i)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('execution input summaries retain metadata only, not supplied values', () => {
  const summary = summarizeAgentInput({
    latestMessage: 'private customer secret',
    email: 'person@example.com',
    apiKey: 'secret-token',
    channel: 'email',
    direction: 'inbound',
    leadId: 'lead-123',
    history: [{ content: 'private history' }],
  })
  const serialized = JSON.stringify(summary)
  assert.equal(summary.hasLeadId, true)
  assert.equal(summary.historyCount, 1)
  assert.equal(summary.channel, 'email')
  assert.equal(serialized.includes('private customer secret'), false)
  assert.equal(serialized.includes('person@example.com'), false)
  assert.equal(serialized.includes('secret-token'), false)
  assert.equal(serialized.includes('private history'), false)
})

test('appointment reminders cancel on email suppression and human handover', async () => {
  const originalFetch = globalThis.fetch
  const patches: Array<Record<string, unknown>> = []
  const sentEmails: unknown[] = []
  let queriedValidSuppressionSchema = false
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/rpc/claim_due_actions')) {
      return new Response(JSON.stringify([{
        id: 'reminder-action', workspace_id: 'ws-1', execution_id: null, action_type: 'appointment_reminder',
        entity_id: 'apt-1', attempts: 1, idempotency_key: 'reminder-1',
        payload: { appointment_id: 'apt-1', lead_id: 'lead-1', channel: 'email', conversation_id: 'conv-1' },
      }]), { status: 200 })
    }
    if (url.includes('/appointments?')) return new Response(JSON.stringify([{ id: 'apt-1', status: 'booked' }]), { status: 200 })
    if (url.includes('/leads?')) return new Response(JSON.stringify([{
      id: 'lead-1', name: 'Buyer', email_normalized: 'buyer@example.com', company: 'Co', opt_out: false,
      communication_preferences: { email_consent: true },
    }]), { status: 200 })
    if (url.includes('/workspaces?')) return new Response(JSON.stringify([{ is_demo: false }]), { status: 200 })
    if (url.includes('/conversations?')) return new Response(JSON.stringify([{ id: 'conv-1', status: 'waiting_human' }]), { status: 200 })
    if (url.includes('/email_suppressions?')) return new Response(JSON.stringify([{ email_normalized: 'buyer@example.com' }]), { status: 200 })
    if (url.includes('/suppression_list?')) {
      queriedValidSuppressionSchema = url.includes('contact_identifier=eq.buyer%40example.com') &&
        url.includes('channel=in.(all,email)') && !url.includes('value')
      return new Response(JSON.stringify([]), { status: 200 })
    }
    if (url.includes('/scheduled_actions?') && init?.method === 'PATCH') {
      patches.push(JSON.parse(String(init.body)))
      return new Response(null, { status: 204 })
    }
    if (url.includes('api.resend.com')) sentEmails.push(input)
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch
  try {
    const result = await dispatchDueActions({
      ENABLE_BACKGROUND_DISPATCH: 'true',
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      RESEND_API_KEY: 'test',
      RESEND_FROM_EMAIL: 'noreply@example.com',
    })
    assert.equal(result.completed, 1)
    assert.equal(patches[0]?.state, 'cancelled')
    assert.equal(sentEmails.length, 0)
    assert.equal(queriedValidSuppressionSchema, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})
