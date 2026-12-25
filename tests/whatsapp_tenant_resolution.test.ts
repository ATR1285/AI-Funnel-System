import test from 'node:test'
import assert from 'node:assert/strict'
import app from '../worker/src/app.ts'

const wsA = '00000000-0000-4000-8000-000000000001'
const wsB = '00000000-0000-4000-8000-000000000002'
const secret = 'test-wa-secret'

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

function makeWaPayload(phoneNumberId: string, from = '15550009999', text = 'Hello') {
  return JSON.stringify({
    entry: [{
      changes: [{
        value: {
          metadata: { phone_number_id: phoneNumberId },
          contacts: [{ profile: { name: 'WA Buyer' } }],
          messages: [{ id: `wamid-${Date.now()}`, from, text: { body: text } }],
        },
      }],
    }],
  })
}

const liveEnv = {
  APP_ORIGIN: 'http://localhost:5173',
  DEMO_MODE: 'false',
  SUPABASE_URL: 'https://mock-proj.supabase.co',
  SUPABASE_ANON_KEY: 'mock-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
  META_WHATSAPP_APP_SECRET: secret,
}

test('WhatsApp tenant resolution — valid mapped phone_number_id routes only to mapped workspace', async () => {
  const origFetch = globalThis.fetch
  let createdLeadWs: string | null = null

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.includes('/rest/v1/rpc/claim_inbound_webhook_event')) {
      return new Response(
        JSON.stringify([{ claim_status: 'claimed', event_id: 'evt-wa-b', generation: 1, lease_until: new Date(Date.now() + 120000).toISOString(), attempts: 1 }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/inbound_webhook_events')) {
      return new Response(JSON.stringify([{ id: 'evt-wa-b' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/integration_connections?')) {
      return new Response(JSON.stringify([{ workspace_id: wsB }]), { status: 200 })
    }
    if (method === 'GET' && url.includes('/rest/v1/leads?')) {
      assert.ok(url.includes(`workspace_id=eq.${wsB}`), 'Must scope lead lookup to wsB')
      return new Response(JSON.stringify([]), { status: 200 })
    }
    if (method === 'POST' && url.includes('/rest/v1/leads')) {
      const body = JSON.parse(String(init?.body)) as { workspace_id: string }
      createdLeadWs = body.workspace_id
      return new Response(JSON.stringify([{ id: 'lead-wa-b' }]), { status: 201 })
    }
    if (url.includes('/rest/v1/conversations')) {
      return new Response(JSON.stringify([{ id: 'conv-wa-b' }]), { status: 201 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const payload = makeWaPayload('pn-ws-b')
    const sig = await signBody(payload, secret)
    const res = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig },
        body: payload,
      },
      liveEnv
    )
    assert.equal(res.status, 200)
    assert.equal(createdLeadWs, wsB)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('WhatsApp tenant resolution — unknown phone_number_id fails closed with 422 and never falls back', async () => {
  const origFetch = globalThis.fetch
  let touchedWorkspacesFallback = false
  let touchedLeads = false

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/rest/v1/rpc/claim_inbound_webhook_event')) {
      return new Response(
        JSON.stringify([{ claim_status: 'claimed', event_id: 'evt-wa-b', generation: 1, lease_until: new Date(Date.now() + 120000).toISOString(), attempts: 1 }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/inbound_webhook_events')) {
      return new Response(JSON.stringify([{ id: 'evt-wa-b' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/integration_connections?')) {
      return new Response(JSON.stringify([]), { status: 200 })
    }
    if (url.includes('/rest/v1/workspaces?')) {
      touchedWorkspacesFallback = true
      return new Response(JSON.stringify([{ id: wsA }]), { status: 200 })
    }
    if (url.includes('/rest/v1/leads')) {
      touchedLeads = true
      return new Response(JSON.stringify([]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const payload = makeWaPayload('pn-unknown')
    const sig = await signBody(payload, secret)
    const res = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig },
        body: payload,
      },
      liveEnv
    )
    assert.equal(res.status, 422)
    assert.equal(touchedWorkspacesFallback, false, 'Must NEVER fall back to first active workspace')
    assert.equal(touchedLeads, false, 'Must NEVER create or update a lead for an unmapped phone number')
  } finally {
    globalThis.fetch = origFetch
  }
})

test('WhatsApp tenant resolution — header workspace mismatch returns 403 and touches no leads', async () => {
  const origFetch = globalThis.fetch
  let touchedLeads = false

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/rest/v1/rpc/claim_inbound_webhook_event')) {
      return new Response(
        JSON.stringify([{ claim_status: 'claimed', event_id: 'evt-wa-b', generation: 1, lease_until: new Date(Date.now() + 120000).toISOString(), attempts: 1 }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/inbound_webhook_events')) {
      return new Response(JSON.stringify([{ id: 'evt-wa-b' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/integration_connections?')) {
      return new Response(JSON.stringify([{ workspace_id: wsB }]), { status: 200 })
    }
    if (url.includes('/rest/v1/leads')) {
      touchedLeads = true
      return new Response(JSON.stringify([]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const payload = makeWaPayload('pn-ws-b')
    const sig = await signBody(payload, secret)
    const res = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': sig,
          'X-Workspace-Id': wsA,
        },
        body: payload,
      },
      liveEnv
    )
    assert.equal(res.status, 403)
    const body = (await res.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'WORKSPACE_MISMATCH')
    assert.equal(touchedLeads, false)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('WhatsApp tenant resolution — ambiguous mapping across multiple workspaces returns 422', async () => {
  const origFetch = globalThis.fetch
  let touchedLeads = false

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/rest/v1/rpc/claim_inbound_webhook_event')) {
      return new Response(
        JSON.stringify([{ claim_status: 'claimed', event_id: 'evt-wa-b', generation: 1, lease_until: new Date(Date.now() + 120000).toISOString(), attempts: 1 }]),
        { status: 200 }
      )
    }
    if (url.includes('/rest/v1/inbound_webhook_events')) {
      return new Response(JSON.stringify([{ id: 'evt-wa-b' }]), { status: 200 })
    }
    if (url.includes('/rest/v1/integration_connections?')) {
      return new Response(JSON.stringify([{ workspace_id: wsA }, { workspace_id: wsB }]), { status: 200 })
    }
    if (url.includes('/rest/v1/leads')) {
      touchedLeads = true
      return new Response(JSON.stringify([]), { status: 200 })
    }
    return new Response(JSON.stringify([]), { status: 200 })
  }) as typeof fetch

  try {
    const payload = makeWaPayload('pn-dup')
    const sig = await signBody(payload, secret)
    const res = await app.request(
      '/api/v1/webhooks/whatsapp',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig },
        body: payload,
      },
      liveEnv
    )
    assert.equal(res.status, 422)
    assert.equal(touchedLeads, false)
  } finally {
    globalThis.fetch = origFetch
  }
})
