import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import app from '../worker/src/app.ts'

const demoEnv = { DEMO_MODE: 'true', APP_ORIGIN: 'http://localhost:5173' }
const secret = 'test-wa-p3a-secret'
const wsB = '00000000-0000-4000-8000-000000000002'

async function signBody(body: string, key: string): Promise<string> {
  const enc = new TextEncoder()
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(body))
  const hex = Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('')
  return `sha256=${hex}`
}

function waPayload(id: string, from: string, text: string, phoneNumberId = 'pn-ws-b') {
  return JSON.stringify({
    entry: [{
      changes: [{
        value: {
          metadata: { phone_number_id: phoneNumberId },
          contacts: [{ profile: { name: 'WA Test Buyer' } }],
          messages: [{ id, from, text: { body: text } }],
        },
      }],
    }],
  })
}

test('Phase 3A WhatsApp (demo) — global opt-out, channel-specific opt-out, ambiguous review, and dedup', async () => {
  // 1. Global opt-out
  const globalId = `wamid-global-${Date.now()}`
  const globalRes = await app.request(
    '/api/v1/webhooks/whatsapp',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: waPayload(globalId, '15557000001', 'STOP'),
    },
    demoEnv
  )
  assert.equal(globalRes.status, 200)
  const globalBody = (await globalRes.json()) as { status: string; scope?: string }
  assert.equal(globalBody.status, 'opt_out_recorded')
  assert.equal(globalBody.scope, 'global')

  // 2. Duplicate provider message ID is ignored
  const dupRes = await app.request(
    '/api/v1/webhooks/whatsapp',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: waPayload(globalId, '15557000001', 'STOP'),
    },
    demoEnv
  )
  assert.equal(dupRes.status, 200)
  assert.equal(((await dupRes.json()) as { status: string }).status, 'duplicate_ignored')

  // 3. WhatsApp-specific opt-out
  const waOnlyRes = await app.request(
    '/api/v1/webhooks/whatsapp',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: waPayload(`wamid-wa-${Date.now()}`, '15557000002', 'Stop WhatsApp messages.'),
    },
    demoEnv
  )
  assert.equal(waOnlyRes.status, 200)
  const waOnlyBody = (await waOnlyRes.json()) as { status: string; scope?: string }
  assert.equal(waOnlyBody.status, 'opt_out_recorded')
  assert.equal(waOnlyBody.scope, 'whatsapp')

  // 4. Ambiguous message routes to waiting_human without recording opt-out
  const ambRes = await app.request(
    '/api/v1/webhooks/whatsapp',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: waPayload(`wamid-amb-${Date.now()}`, '15557000003', 'Leave me alone'),
    },
    demoEnv
  )
  assert.equal(ambRes.status, 200)
  const ambBody = (await ambRes.json()) as { status: string }
  assert.equal(ambBody.status, 'opt_out_review_required')

  // 5. Ordinary message follows normal received flow
  const okRes = await app.request(
    '/api/v1/webhooks/whatsapp',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: waPayload(`wamid-ok-${Date.now()}`, '15557000004', 'I want to stop by tomorrow for a villa tour.'),
    },
    demoEnv
  )
  assert.equal(okRes.status, 200)
  assert.equal(((await okRes.json()) as { status: string }).status, 'received')
})

test('Phase 3A WhatsApp (live mock) — invalid signature rejected; persistence failure returns 503 and halts AI', async () => {
  const origFetch = globalThis.fetch
  const liveEnv = {
    APP_ORIGIN: 'http://localhost:5173',
    DEMO_MODE: 'false',
    SUPABASE_URL: 'https://mock-proj.supabase.co',
    SUPABASE_ANON_KEY: 'mock-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
    META_WHATSAPP_APP_SECRET: secret,
  }
  let fetchCalls = 0
  let aiCalled = false
  let transitionedState: string | null = null
  let claimStatusToReturn: 'claimed' | 'completed' | 'in_progress' = 'claimed'

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls += 1
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.includes('api.openai.com')) {
      aiCalled = true
      throw new Error('Must not call AI on opt-out or failure')
    }
    if (url.includes('/rest/v1/rpc/claim_inbound_webhook_event')) {
      return new Response(
        JSON.stringify([{
          claim_status: claimStatusToReturn,
          event_id: 'evt-wa-1',
          generation: 1,
          lease_until: new Date(Date.now() + 120000).toISOString(),
          attempts: 1,
        }]),
        { status: 200 }
      )
    }
    if (method === 'PATCH' && url.includes('/rest/v1/inbound_webhook_events')) {
      const body = JSON.parse(String(init?.body)) as { state: string }
      transitionedState = body.state
      return new Response(JSON.stringify([{ id: 'evt-wa-1' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/integration_connections?')) {
      return new Response(JSON.stringify([{ workspace_id: wsB }]), { status: 200 })
    }
    if (method === 'GET' && url.includes('/rest/v1/leads?')) {
      return new Response(JSON.stringify([{ id: 'lead-wa-fail' }]), { status: 200 })
    }
    if (method === 'PATCH' && url.includes('/rest/v1/leads?')) {
      return new Response(JSON.stringify({ message: 'db down' }), { status: 500 })
    }
    if (url.includes('/rest/v1/conversations')) {
      return new Response(JSON.stringify([{ id: 'conv-wa-fail' }]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    // 1. Invalid signature causes zero fetches
    const badSigRes = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=bad' },
        body: waPayload(`wamid-bad-${Date.now()}`, '15557000005', 'STOP'),
      },
      liveEnv
    )
    assert.equal(badSigRes.status, 401)
    assert.equal(fetchCalls, 0)

    // 2. Valid signature + DB failure on persistOptOut returns 503 and never invokes AI
    const payload = waPayload(`wamid-fail-${Date.now()}`, '15557000005', 'STOP')
    const sig = await signBody(payload, secret)
    const failRes = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig },
        body: payload,
      },
      liveEnv
    )
    assert.equal(failRes.status, 503)
    assert.equal(aiCalled, false)
    assert.equal(transitionedState, 'failed_retryable')

    // 3. Completed duplicate returns duplicate_ignored without touching leads
    claimStatusToReturn = 'completed'
    const dupPayload = waPayload(`wamid-dup-${Date.now()}`, '15557000005', 'STOP')
    const dupSig = await signBody(dupPayload, secret)
    const dupRes = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': dupSig },
        body: dupPayload,
      },
      liveEnv
    )
    assert.equal(dupRes.status, 200)
    assert.equal(((await dupRes.json()) as { status: string }).status, 'duplicate_ignored')

    // 4. Active in_progress claim returns 409 without concurrent processing
    claimStatusToReturn = 'in_progress'
    const progPayload = waPayload(`wamid-prog-${Date.now()}`, '15557000005', 'STOP')
    const progSig = await signBody(progPayload, secret)
    const progRes = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': progSig },
        body: progPayload,
      },
      liveEnv
    )
    assert.equal(progRes.status, 409)
    assert.equal(((await progRes.json()) as { status: string }).status, 'in_progress')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Phase 3A.3 — persists inbound_event_id, transitions failed_retryable on unexpected throw, and validates FK migration SQL', async () => {
  const origFetch = globalThis.fetch
  const liveEnv = {
    APP_ORIGIN: 'http://localhost:5173',
    DEMO_MODE: 'false',
    SUPABASE_URL: 'https://mock-proj.supabase.co',
    SUPABASE_ANON_KEY: 'mock-anon',
    SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
    META_WHATSAPP_APP_SECRET: secret,
  }

  let savedMessageBody: Record<string, unknown> | null = null
  let throwOnMessageInsert = false
  let failTransitionPatch = false
  let transitionPatchUrl = ''
  let transitionPatchBody: Record<string, unknown> | null = null

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.includes('/rest/v1/integration_connections?')) {
      return new Response(JSON.stringify([{ workspace_id: wsB }]), { status: 200 })
    }
    if (url.includes('/rest/v1/rpc/claim_inbound_webhook_event')) {
      return new Response(
        JSON.stringify([{
          claim_status: 'claimed',
          event_id: 'evt-p3a3-1',
          generation: 3,
          lease_until: new Date(Date.now() + 120000).toISOString(),
          attempts: 2,
        }]),
        { status: 200 }
      )
    }
    if (method === 'PATCH' && url.includes('/rest/v1/inbound_webhook_events')) {
      transitionPatchUrl = url
      transitionPatchBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      if (failTransitionPatch) {
        return new Response(JSON.stringify({ message: 'transition down' }), { status: 500 })
      }
      return new Response(JSON.stringify([{ id: 'evt-p3a3-1' }]), { status: 200 })
    }
    if (method === 'GET' && url.includes('/rest/v1/leads?')) {
      return new Response(JSON.stringify([{ id: 'lead-p3a3' }]), { status: 200 })
    }
    if (method === 'GET' && url.includes('/rest/v1/conversations?')) {
      return new Response(JSON.stringify([{ id: 'conv-p3a3' }]), { status: 200 })
    }
    if (method === 'POST' && url.includes('/rest/v1/conversation_messages')) {
      if (throwOnMessageInsert) {
        return new Response(JSON.stringify({ message: 'message insert boom' }), { status: 500 })
      }
      savedMessageBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(null, { status: 201 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    // 1. Happy path includes inbound_event_id matching the claim
    const okPayload = waPayload(`wamid-p3a3-ok-${Date.now()}`, '15557000099', 'Hello villa details')
    const okSig = await signBody(okPayload, secret)
    const okRes = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': okSig },
        body: okPayload,
      },
      liveEnv
    )
    assert.equal(okRes.status, 200)
    assert.equal(savedMessageBody?.inbound_event_id, 'evt-p3a3-1')
    assert.equal(transitionPatchBody?.state, 'completed')
    assert.ok(transitionPatchUrl.includes('generation=eq.3'))
    assert.ok(transitionPatchUrl.includes('owner_token=eq.'))
    assert.ok(transitionPatchUrl.includes('state=eq.claimed'))

    // 2. Unexpected exception after claim transitions event to failed_retryable
    throwOnMessageInsert = true
    transitionPatchBody = null
    transitionPatchUrl = ''
    const errPayload = waPayload(`wamid-p3a3-err-${Date.now()}`, '15557000099', 'Hello again')
    const errSig = await signBody(errPayload, secret)
    const errRes = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': errSig },
        body: errPayload,
      },
      liveEnv
    )
    assert.equal(errRes.status, 500)
    assert.equal(transitionPatchBody?.state, 'failed_retryable')
    assert.ok(transitionPatchUrl.includes('id=eq.evt-p3a3-1'))
    assert.ok(transitionPatchUrl.includes('generation=eq.3'))

    // 3. Transition failure in catch does not hide the original webhook error
    failTransitionPatch = true
    const err2Payload = waPayload(`wamid-p3a3-err2-${Date.now()}`, '15557000099', 'Hello thrice')
    const err2Sig = await signBody(err2Payload, secret)
    const err2Res = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': err2Sig },
        body: err2Payload,
      },
      liveEnv
    )
    assert.equal(err2Res.status, 500)
  } finally {
    globalThis.fetch = origFetch
  }

  // 4. Migration SQL structure check (no SQL executed)
  const sql = readFileSync(
    resolve(process.cwd(), 'supabase/migrations/202612230001_phase3a2_inbound_webhook_events.sql'),
    'utf8'
  )
  assert.ok(sql.includes('fk_conversation_messages_inbound_event_ws'))
  assert.ok(sql.includes('fk_follow_up_tasks_conversation_ws'))
  assert.ok(sql.includes('not valid'))
  assert.ok(sql.includes('orphan_msg_events'))
  assert.ok(sql.includes('orphan_task_convs'))
})
