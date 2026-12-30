import test from 'node:test'
import assert from 'node:assert/strict'
import * as appModule from '../worker/src/app.ts'
import app from '../worker/src/app.ts'
import { evaluateLeadWithBusinessDna } from '../packages/ai-core/src/dna-qualification.ts'
import { defaultDemoRateLimitStore } from '../worker/src/rate-limit.ts'

const demoEnv = { DEMO_MODE: 'true', APP_ORIGIN: 'http://localhost:5173' }
const adminHeaders = { Authorization: 'Bearer buildicy-session-admin-token', 'Content-Type': 'application/json' }
const clientHeaders = { Authorization: 'Bearer buildicy-session-client-token', 'Content-Type': 'application/json' }

const coimbatoreDna = {
  business_profile: {
    business_name: 'Kovai Luxury Estates',
    industry: 'Residential Real Estate',
    location: 'Coimbatore',
    business_hours: '9am-7pm IST',
    timezone: 'Asia/Kolkata',
    brand_tone: 'Consultative',
  },
  services_and_products: {
    offerings: ['Residential Luxury Villa', 'Gated Community Plot'],
    minimum_budget: 8_000_000, // ₹80 lakh
    currency: 'INR',
    pricing_notes: 'Minimum ₹80 lakh residential budget.',
  },
  website_extraction: { website_url: '', extracted_summary: '', extraction_status: 'not_started' as const },
  documents: [],
  target_customer: {
    ideal_customer_profile: 'Families seeking luxury residential villas in Coimbatore within 3 months.',
    target_locations: ['Coimbatore'],
    disqualified_profiles: 'Commercial rentals, agricultural land',
  },
  business_rules_and_restrictions: {
    qualification_rules: ['Minimum budget ₹80 lakh', 'Purchase timeline within 3 months'],
    ai_restrictions: ['Never guarantee bank loan approval'],
    handover_triggers: ['loan guarantee'],
  },
  required_integrations: { whatsapp: false, meta_ads: false, calendar_provider: 'Internal', booking_url: 'https://example.com', crm_provider: '' },
  client_approved: true,
}

test('Auto Qualification Scenarios A-H: submission auto-qualify, PATCH re-eval, missing DNA, provider failure & isolation', async () => {
  // Create isolated Workspace 1 with Coimbatore DNA
  const ws1Res = await app.request('/api/v1/admin/workspaces', {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ name: 'AutoQual WS1', slug: `autoqual-1-${Date.now()}`, is_demo: false, package_code: 'scale' }),
  }, demoEnv)
  assert.equal(ws1Res.status, 201)
  const ws1Id = ((await ws1Res.json()) as { data: { id: string } }).data.id

  const ownerEmail = `aq1-${Date.now()}@example.com`
  await app.request(`/api/v1/admin/workspaces/${ws1Id}/create-owner`, {
    method: 'POST', headers: adminHeaders,
    body: JSON.stringify({ name: 'AQ Owner 1', email: ownerEmail, password: 'Password123!' }),
  }, demoEnv)
  const ws1Token = ((await (await app.request('/api/v1/auth/sign-in', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ownerEmail, password: 'Password123!' }),
  }, demoEnv)).json()) as { data: { access_token: string } }).data.access_token
  const ws1Headers = { Authorization: `Bearer ${ws1Token}`, 'Content-Type': 'application/json' }

  // Scenario E: Missing approved Business DNA -> safe non-qualified evaluation
  const noDnaLead = await app.request('/api/v1/leads', {
    method: 'POST', headers: ws1Headers,
    body: JSON.stringify({
      name: 'No DNA Lead',
      email: `nodna-${Date.now()}@example.com`,
      service: 'Residential Luxury Villa',
      budget: '₹1.2 crore',
      location: 'Coimbatore',
      timeline: '30 days',
    }),
  }, demoEnv)
  assert.equal(noDnaLead.status, 201)
  const noDnaLeadId = ((await noDnaLead.json()) as { data: { id: string; status: string } }).data.id
  const noDnaEvals = ((await (await app.request(`/api/v1/leads/${noDnaLeadId}/evaluations`, { headers: ws1Headers }, demoEnv)).json()) as { data: Array<{ qualification_status: string; dna_version: number | null }> }).data
  assert.equal(noDnaEvals.length, 1)
  assert.notEqual(noDnaEvals[0].qualification_status, 'qualified', 'Missing DNA must never mark lead qualified')

  // Save & approve Business DNA for WS1
  assert.equal((await app.request('/api/v1/business-dna', { method: 'PUT', headers: ws1Headers, body: JSON.stringify(coimbatoreDna) }, demoEnv)).status, 200)
  assert.equal((await app.request(`/api/v1/admin/business-dna/${ws1Id}/approve`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ notes: 'Approved' }) }, demoEnv)).status, 200)

  // Scenario A: Qualified Lead (automatic on creation, no manual button click)
  const qualRes = await app.request('/api/v1/leads', {
    method: 'POST', headers: ws1Headers,
    body: JSON.stringify({
      name: 'Arjun Qualified',
      email: `arjun-${Date.now()}@example.com`,
      service: 'Residential Luxury Villa',
      budget: '₹1.2 crore',
      location: 'Coimbatore',
      timeline: '30 days',
    }),
  }, demoEnv)
  assert.equal(qualRes.status, 201)
  const qualLeadId = ((await qualRes.json()) as { data: { id: string } }).data.id
  const evalA = ((await (await app.request(`/api/v1/leads/${qualLeadId}/evaluations`, { headers: ws1Headers }, demoEnv)).json()) as { data: Array<{ qualification_status: string; score: number; dna_version: number }> }).data
  assert.equal(evalA[0].qualification_status, 'qualified')
  assert.ok(evalA[0].score >= 70)
  assert.equal(evalA[0].dna_version, 1)

  // Scenario B & G: Missing info -> needs_more_info -> PATCH new info -> auto re-evaluates to qualified & preserves history
  const infoRes = await app.request('/api/v1/leads', {
    method: 'POST', headers: ws1Headers,
    body: JSON.stringify({
      name: 'Ravi Missing Info',
      email: `ravi-${Date.now()}@example.com`,
      service: 'Residential Luxury Villa',
      location: 'Coimbatore',
    }),
  }, demoEnv)
  assert.equal(infoRes.status, 201)
  const infoLeadId = ((await infoRes.json()) as { data: { id: string } }).data.id
  const evalB = ((await (await app.request(`/api/v1/leads/${infoLeadId}/evaluations`, { headers: ws1Headers }, demoEnv)).json()) as { data: Array<{ qualification_status: string; missing_information: string[] }> }).data
  assert.equal(evalB[0].qualification_status, 'needs_more_info')
  assert.ok(evalB[0].missing_information.length >= 1)

  // PATCH lead with missing budget & timeline -> automatic re-evaluation
  const patchRes = await app.request(`/api/v1/leads/${infoLeadId}`, {
    method: 'PATCH', headers: ws1Headers,
    body: JSON.stringify({ budget: '₹1.1 crore', budget_numeric: 11_000_000, timeline: '30 days', timeline_days: 30 }),
  }, demoEnv)
  assert.equal(patchRes.status, 200)
  const evalG = ((await (await app.request(`/api/v1/leads/${infoLeadId}/evaluations`, { headers: ws1Headers }, demoEnv)).json()) as { data: Array<{ qualification_status: string }> }).data
  assert.equal(evalG.length, 2, 'Previous evaluation preserved and new evaluation appended')
  assert.equal(evalG[0].qualification_status, 'qualified', 'Latest evaluation updated to qualified after PATCH')

  // Scenario C: Disqualified Lead
  const disqRes = await app.request('/api/v1/leads', {
    method: 'POST', headers: ws1Headers,
    body: JSON.stringify({
      name: 'Sam Disqualified',
      email: `sam-${Date.now()}@example.com`,
      service: 'Commercial rentals',
      budget: '₹20 lakh',
      location: 'Coimbatore',
      timeline: '30 days',
    }),
  }, demoEnv)
  assert.equal(disqRes.status, 201)
  const disqLeadId = ((await disqRes.json()) as { data: { id: string } }).data.id
  const evalC = ((await (await app.request(`/api/v1/leads/${disqLeadId}/evaluations`, { headers: ws1Headers }, demoEnv)).json()) as { data: Array<{ qualification_status: string }> }).data
  assert.equal(evalC[0].qualification_status, 'disqualified')

  // Scenario H: Workspace Isolation (default demo client cannot read WS1 evaluations)
  const crossEval = await app.request(`/api/v1/leads/${qualLeadId}/evaluations`, { headers: clientHeaders }, demoEnv)
  assert.equal(crossEval.status, 404)

  // Cleanup WS1
  await app.request(`/api/v1/admin/workspaces/${ws1Id}`, { method: 'DELETE', headers: adminHeaders }, demoEnv)
})

test('Scenario F: AI Provider Failure falls back safely to deterministic Business DNA rules', async () => {
  const failingProvider = {
    name: 'mock-failing-ai',
    model: 'gpt-4o-mini',
    async generateJson() {
      throw new Error('Simulated AI provider timeout')
    },
  } as unknown as Parameters<typeof evaluateLeadWithBusinessDna>[0]['provider']

  const res = await evaluateLeadWithBusinessDna({
    dnaResolution: { ok: true, workspaceId: 'ws-f', version: 2, dna: coimbatoreDna },
    lead: {
      leadId: 'lead-f',
      name: 'Fallback Lead',
      serviceInquiry: 'Residential Luxury Villa',
      budgetText: '₹1.2 crore',
      location: 'Coimbatore',
      timelineText: '30 days',
    },
    provider: failingProvider,
  })
  assert.equal(res.qualification_status, 'qualified')
  assert.equal(res.dna_version, 2)
  assert.equal(res.provider, 'dna-rule-engine')
})

const TEST_ANON_KEY = 'test-anon-key-secret-9f8e7d'
const TEST_SERVICE_ROLE_KEY = 'test-service-role-secret-6c5b4a'
const TEST_USER_TOKEN = 'test-user-access-token-3a2b1c'
const liveTestEnv = {
  SUPABASE_URL: 'https://mock-cas.supabase.co',
  SUPABASE_ANON_KEY: TEST_ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: TEST_SERVICE_ROLE_KEY,
  DEMO_MODE: 'false',
  APP_ORIGIN: 'http://localhost:5173',
}

type CapturedLogEntry = { level: string; args: unknown[] }
type RecordedPatchRequest = {
  url: string
  method: string
  headers: Record<string, string>
  body: Record<string, unknown>
}
type RecordedRpcCall = {
  path: string
  body: Record<string, unknown>
}

interface MockLeadHarnessOptions {
  workspaceId?: string
  leadId?: string
  initialPrefs: unknown
  omitPrefsColumn?: boolean
  initialUpdatedAt?: string
  rpcAdvancesTimestamp?: string
  onLeadGet?: (getIndex: number, state: { communication_preferences: unknown; hasPrefsColumn: boolean; updated_at: string; status: string }) => Promise<{ status: number; bodyText: string } | void> | { status: number; bodyText: string } | void
  onLeadPatch?: (patchIndex: number, req: RecordedPatchRequest, state: { communication_preferences: unknown; hasPrefsColumn: boolean; updated_at: string; status: string }) => Promise<{ status: number; bodyText: string } | void> | { status: number; bodyText: string } | void
}

async function runWithMockedSupabase(
  options: MockLeadHarnessOptions,
  fn: (ctx: {
    workspaceId: string
    leadId: string
    state: { communication_preferences: unknown; hasPrefsColumn: boolean; updated_at: string; status: string }
    leadGetUrls: string[]
    leadPatches: RecordedPatchRequest[]
    rpcStatusCalls: RecordedRpcCall[]
    logs: CapturedLogEntry[]
    submitFunnelQualification: (overrides?: Record<string, unknown>) => Promise<Response>
    createAuthenticatedLead: (overrides?: Record<string, unknown>) => Promise<Response>
  }) => Promise<void>
) {
  const workspaceId = options.workspaceId ?? '11111111-1111-4111-8111-111111111111'
  const leadId = options.leadId ?? '22222222-2222-4222-8222-222222222222'
  const state = {
    communication_preferences: options.initialPrefs,
    hasPrefsColumn: !options.omitPrefsColumn,
    updated_at: options.initialUpdatedAt ?? '2026-12-21T08:00:00.000000+00:00',
    status: 'new',
  }

  const leadGetUrls: string[] = []
  const leadPatches: RecordedPatchRequest[] = []
  const rpcStatusCalls: RecordedRpcCall[] = []
  const logs: CapturedLogEntry[] = []

  const origFetch = globalThis.fetch
  const origWarn = console.warn
  const origError = console.error
  const origLog = console.log

  console.warn = (...args: unknown[]) => { logs.push({ level: 'warn', args }) }
  console.error = (...args: unknown[]) => { logs.push({ level: 'error', args }) }
  console.log = (...args: unknown[]) => { logs.push({ level: 'log', args }) }

  const toHeaderRecord = (headersInit?: HeadersInit): Record<string, string> => {
    const out: Record<string, string> = {}
    new Headers(headersInit).forEach((v, k) => {
      out[k.toLowerCase()] = v
    })
    return out
  }

  const jsonResponse = (status: number, payload: unknown) =>
    new Response(payload === undefined ? '' : JSON.stringify(payload), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const parsedUrl = new URL(urlStr)
    const method = (init?.method ?? 'GET').toUpperCase()
    const reqHeaders = toHeaderRecord(init?.headers)
    const rawBody = typeof init?.body === 'string' ? init.body : ''
    const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}

    if (parsedUrl.pathname === '/auth/v1/user') {
      return jsonResponse(200, { id: '33333333-3333-4333-8333-333333333333' })
    }
    if (parsedUrl.pathname === '/rest/v1/workspace_memberships') {
      return jsonResponse(200, [{
        workspace_id: workspaceId,
        role_id: 'role-owner',
        status: 'active',
        roles: { code: 'owner' },
        workspaces: { status: 'active' },
      }])
    }
    if (parsedUrl.pathname === '/rest/v1/workspace_modules') {
      return jsonResponse(200, [{ enabled: true }])
    }
    if (parsedUrl.pathname === '/rest/v1/role_permissions') {
      return jsonResponse(200, [{ permission_code: 'leads.manage' }])
    }
    if (parsedUrl.pathname === '/rest/v1/business_dna_profiles') {
      return jsonResponse(200, [{
        workspace_id: workspaceId,
        status: 'approved',
        approved_version: 1,
        updated_at: '2026-12-21T07:00:00.000000+00:00',
      }])
    }
    if (parsedUrl.pathname === '/rest/v1/business_dna_versions') {
      return jsonResponse(200, [{
        workspace_id: workspaceId,
        version: 1,
        dna_payload: coimbatoreDna,
        status: 'approved',
        created_at: '2026-12-21T07:00:00.000000+00:00',
      }])
    }
    if (parsedUrl.pathname === '/rest/v1/rpc/submit_public_funnel') {
      return jsonResponse(200, { lead_id: leadId, workspace_id: workspaceId })
    }
    if (parsedUrl.pathname === '/rest/v1/notifications' || parsedUrl.pathname === '/rest/v1/workflow_events') {
      return jsonResponse(200, [])
    }
    if (parsedUrl.pathname === '/rest/v1/qualification_results') {
      return jsonResponse(200, [{ id: '44444444-4444-4444-8444-444444444444', ...parsedBody }])
    }
    if (parsedUrl.pathname === '/rest/v1/rpc/update_lead_status') {
      rpcStatusCalls.push({ path: parsedUrl.pathname, body: parsedBody })
      if (typeof parsedBody.requested_status === 'string') {
        state.status = parsedBody.requested_status
      }
      if (options.rpcAdvancesTimestamp) {
        state.updated_at = options.rpcAdvancesTimestamp
      }
      return jsonResponse(200, { id: leadId, status: state.status, updated_at: state.updated_at })
    }
    if (parsedUrl.pathname === '/rest/v1/leads' && method === 'POST') {
      return jsonResponse(201, [{
        id: leadId,
        workspace_id: workspaceId,
        name: parsedBody.name ?? 'Lead',
        email_normalized: parsedBody.email_normalized ?? 'lead@example.com',
        company: parsedBody.company ?? '',
        status: 'new',
        source: parsedBody.source ?? 'manual',
        created_at: state.updated_at,
        updated_at: state.updated_at,
        communication_preferences: state.hasPrefsColumn ? state.communication_preferences : undefined,
      }])
    }
    if (parsedUrl.pathname === '/rest/v1/leads' && method === 'GET') {
      leadGetUrls.push(urlStr)
      if (options.onLeadGet) {
        const override = await options.onLeadGet(leadGetUrls.length, state)
        if (override) {
          return new Response(override.bodyText, {
            status: override.status,
            headers: { 'Content-Type': 'application/json' },
          })
        }
      }
      const row: Record<string, unknown> = { updated_at: state.updated_at }
      if (state.hasPrefsColumn) {
        row.communication_preferences = state.communication_preferences
      }
      return jsonResponse(200, [row])
    }
    if (parsedUrl.pathname === '/rest/v1/leads' && method === 'PATCH') {
      const recorded: RecordedPatchRequest = {
        url: urlStr,
        method,
        headers: reqHeaders,
        body: parsedBody,
      }
      leadPatches.push(recorded)
      if (options.onLeadPatch) {
        const override = await options.onLeadPatch(leadPatches.length, recorded, state)
        if (override) {
          return new Response(override.bodyText, {
            status: override.status,
            headers: { 'Content-Type': 'application/json' },
          })
        }
      }
      // Simulate PostgREST updated_at=eq.<ts> filter matching verbatim timestamp
      const rawUpdatedFilter = parsedUrl.searchParams.get('updated_at')
      if (rawUpdatedFilter && rawUpdatedFilter.startsWith('eq.')) {
        const expectedTs = rawUpdatedFilter.slice(3)
        if (expectedTs !== state.updated_at) {
          return jsonResponse(200, [])
        }
      }
      if ('communication_preferences' in parsedBody) {
        state.communication_preferences = parsedBody.communication_preferences
        state.hasPrefsColumn = true
      }
      if (typeof parsedBody.updated_at === 'string') {
        state.updated_at = parsedBody.updated_at
      }
      if (typeof parsedBody.status === 'string') {
        state.status = parsedBody.status
      }
      return jsonResponse(200, [{
        id: leadId,
        workspace_id: workspaceId,
        status: state.status,
        communication_preferences: state.communication_preferences,
        updated_at: state.updated_at,
      }])
    }

    throw new Error(`Unexpected mocked fetch call: ${method} ${urlStr}`)
  }) as typeof fetch

  try {
    await fn({
      workspaceId,
      leadId,
      state,
      leadGetUrls,
      leadPatches,
      rpcStatusCalls,
      logs,
      submitFunnelQualification: (overrides = {}) =>
        app.request('/api/v1/public/funnels/test-funnel/submissions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            consent: true,
            answers: {
              name: 'Ananya Buyer',
              email: 'ananya@example.com',
              service: 'Residential Luxury Villa',
              budget: '₹1.2 crore',
              location: 'Coimbatore',
              timeline: '30 days',
              ...overrides,
            },
          }),
        }, liveTestEnv),
      createAuthenticatedLead: (overrides = {}) =>
        app.request('/api/v1/leads', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${TEST_USER_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: 'Vikram Authenticated',
            email: 'vikram@example.com',
            service: 'Residential Luxury Villa',
            budget: '₹1.2 crore',
            location: 'Coimbatore',
            timeline: '30 days',
            source: 'web',
            ...overrides,
          }),
        }, liveTestEnv),
    })
  } finally {
    defaultDemoRateLimitStore.reset()
    globalThis.fetch = origFetch
    console.warn = origWarn
    console.error = origError
    console.log = origLog
  }
}

function assertNoSecretsInLogsOrErrors(logs: CapturedLogEntry[], errorText = '') {
  const serializedLogs = logs.map((entry) => JSON.stringify(entry)).join('\n')
  const combined = `${serializedLogs}\n${errorText}`
  assert.equal(combined.includes(TEST_ANON_KEY), false, 'SUPABASE_ANON_KEY leaked in logs or errors')
  assert.equal(combined.includes(TEST_SERVICE_ROLE_KEY), false, 'SUPABASE_SERVICE_ROLE_KEY leaked in logs or errors')
  assert.equal(combined.includes(TEST_USER_TOKEN), false, 'User accessToken leaked in logs or errors')
  assert.equal(combined.includes(`Bearer ${TEST_SERVICE_ROLE_KEY}`), false, 'Service Authorization header leaked')
  assert.equal(combined.includes(`Bearer ${TEST_USER_TOKEN}`), false, 'User Authorization header leaked')
}

test('Workstream A — A1: Existing email_consent remains unchanged and CAS PATCH updates only prefs + updated_at', async () => {
  await runWithMockedSupabase({
    initialPrefs: { email_consent: true },
    initialUpdatedAt: '2026-12-21T08:01:00.000000+00:00',
  }, async ({ submitFunnelQualification, leadGetUrls, leadPatches, state, logs }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadGetUrls.length, 1)
    assert.equal(leadPatches.length, 1)
    assert.equal(leadPatches[0].headers['apikey'], TEST_SERVICE_ROLE_KEY)
    assert.equal(leadPatches[0].headers['authorization'], `Bearer ${TEST_SERVICE_ROLE_KEY}`)
    assert.equal(leadPatches[0].headers['prefer'], 'return=representation')
    assert.equal('status' in leadPatches[0].body, false, 'CAS PATCH must not contain status')
    assert.equal(typeof leadPatches[0].body.updated_at, 'string')
    const prefs = leadPatches[0].body.communication_preferences as Record<string, unknown>
    assert.equal(prefs.email_consent, true)
    assert.equal(prefs.service, 'Residential Luxury Villa')
    assert.equal((state.communication_preferences as Record<string, unknown>).email_consent, true)
    assertNoSecretsInLogsOrErrors(logs)
  })
})

test('Workstream A — A2: Existing whatsapp_consent remains unchanged', async () => {
  await runWithMockedSupabase({
    initialPrefs: { whatsapp_consent: true },
  }, async ({ submitFunnelQualification, leadPatches }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadPatches.length, 1)
    const prefs = leadPatches[0].body.communication_preferences as Record<string, unknown>
    assert.equal(prefs.whatsapp_consent, true)
  })
})

test('Workstream A — A3: Existing opted_out remains unchanged', async () => {
  await runWithMockedSupabase({
    initialPrefs: { opted_out: true, email_consent: false },
  }, async ({ submitFunnelQualification, leadPatches, state }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadPatches.length, 1)
    const prefs = leadPatches[0].body.communication_preferences as Record<string, unknown>
    assert.equal(prefs.opted_out, true)
    assert.equal(prefs.email_consent, false)
    assert.equal((state.communication_preferences as Record<string, unknown>).opted_out, true)
  })
})

test('Workstream A — A4: Unknown preference keys remain unchanged', async () => {
  await runWithMockedSupabase({
    initialPrefs: { preferred_language: 'ta', custom_meta: { vip: true, source_campaign: 'diwali' } },
  }, async ({ submitFunnelQualification, leadPatches }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadPatches.length, 1)
    const prefs = leadPatches[0].body.communication_preferences as Record<string, unknown>
    assert.equal(prefs.preferred_language, 'ta')
    assert.deepEqual(prefs.custom_meta, { vip: true, source_campaign: 'diwali' })
  })
})

test('Workstream A — A5: Qualification fields update correctly via authenticated user-token path', async () => {
  await runWithMockedSupabase({
    initialPrefs: { service: 'Old Service', budget: '₹10 lakh', recovery_score: 5, email_consent: true },
  }, async ({ createAuthenticatedLead, leadPatches, logs }) => {
    const res = await createAuthenticatedLead({
      service: 'Gated Community Plot',
      budget: '₹1.5 crore',
      location: 'Coimbatore',
      timeline: '45 days',
    })
    assert.equal(res.status, 201)
    assert.equal(leadPatches.length, 1)
    assert.equal(leadPatches[0].headers['apikey'], TEST_ANON_KEY)
    assert.equal(leadPatches[0].headers['authorization'], `Bearer ${TEST_USER_TOKEN}`)
    assert.deepEqual(Object.keys(leadPatches[0].body).sort(), ['communication_preferences', 'updated_at'])
    const prefs = leadPatches[0].body.communication_preferences as Record<string, unknown>
    assert.equal(prefs.email_consent, true)
    assert.equal(prefs.service, 'Gated Community Plot')
    assert.equal(prefs.budget, '₹1.5 crore')
    assert.equal(prefs.location, 'Coimbatore')
    assert.equal(prefs.timeline, '45 days')
    assert.equal(typeof prefs.recovery_score, 'number')
    assert.ok((prefs.recovery_score as number) >= 70)
    assertNoSecretsInLogsOrErrors(logs)
  })
})

test('Workstream A — A6: Missing and empty preferences are handled safely without inventing consent', async () => {
  // Case 6a: Empty {} preferences object
  await runWithMockedSupabase({
    initialPrefs: {},
  }, async ({ submitFunnelQualification, leadPatches }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadPatches.length, 1)
    const prefs = leadPatches[0].body.communication_preferences as Record<string, unknown>
    assert.equal('email_consent' in prefs, false, 'Empty prefs must not invent email_consent')
    assert.equal('whatsapp_consent' in prefs, false, 'Empty prefs must not invent whatsapp_consent')
    assert.equal('opted_out' in prefs, false, 'Empty prefs must not invent opted_out')
    assert.equal(prefs.service, 'Residential Luxury Villa')
  })

  // Case 6b: Missing (undefined) communication_preferences column in GET row
  await runWithMockedSupabase({
    initialPrefs: undefined,
    omitPrefsColumn: true,
  }, async ({ submitFunnelQualification, leadPatches }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadPatches.length, 0, 'Missing communication_preferences must emit zero PATCH requests')
  })
})

test('Workstream A — A7: Null, malformed, and non-object preferences emit zero PATCH requests', async () => {
  const invalidValues: unknown[] = [null, '{malformed-json', ['wa'], 'plain-string', 42, true]
  for (const invalid of invalidValues) {
    await runWithMockedSupabase({
      initialPrefs: invalid,
    }, async ({ submitFunnelQualification, leadPatches, state }) => {
      const res = await submitFunnelQualification()
      assert.equal(res.status, 201)
      assert.equal(leadPatches.length, 0, `Invalid prefs (${JSON.stringify(invalid)}) must issue zero PATCH requests`)
      assert.deepEqual(state.communication_preferences, invalid)
    })
  }
})

test('Workstream A — A8: Repeated qualification preserves existing consent data across consecutive runs', async () => {
  await runWithMockedSupabase({
    initialPrefs: { email_consent: true, whatsapp_consent: false, opted_out: false, note: 'retain-me' },
    initialUpdatedAt: '2026-12-21T08:05:00.000000+00:00',
  }, async ({ submitFunnelQualification, leadPatches, state }) => {
    assert.equal((await submitFunnelQualification({ service: 'Residential Luxury Villa' })).status, 201)
    assert.equal((await submitFunnelQualification({ service: 'Gated Community Plot' })).status, 201)
    assert.equal(leadPatches.length, 2)
    const prefs = state.communication_preferences as Record<string, unknown>
    assert.equal(prefs.email_consent, true)
    assert.equal(prefs.whatsapp_consent, false)
    assert.equal(prefs.opted_out, false)
    assert.equal(prefs.note, 'retain-me')
    assert.equal(prefs.service, 'Gated Community Plot')
  })
})

test('Workstream A — A9: Concurrent opt-out triggers CAS miss; retry re-reads and preserves opt-out', async () => {
  const T1 = '2026-12-21T08:10:00.111111+00:00'
  const T2 = '2026-12-21T08:10:05.222222+00:00'
  await runWithMockedSupabase({
    initialPrefs: { email_consent: true },
    initialUpdatedAt: T1,
    onLeadPatch: (patchIdx, _req, st) => {
      if (patchIdx === 1) {
        // Simulate concurrent opt-out committed between GET #1 and PATCH #1
        st.communication_preferences = { email_consent: true, opted_out: true }
        st.updated_at = T2
        return { status: 200, bodyText: '[]' }
      }
      return undefined
    },
  }, async ({ submitFunnelQualification, leadGetUrls, leadPatches, state }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadGetUrls.length, 2)
    assert.equal(leadPatches.length, 2)
    assert.ok(leadPatches[0].url.includes(`updated_at=eq.${encodeURIComponent(T1)}`))
    assert.ok(leadPatches[1].url.includes(`updated_at=eq.${encodeURIComponent(T2)}`))
    const retryPrefs = leadPatches[1].body.communication_preferences as Record<string, unknown>
    assert.equal(retryPrefs.opted_out, true, 'Retry must rebuild from fresh GET state and preserve opted_out')
    assert.equal(retryPrefs.email_consent, true)
    assert.equal((state.communication_preferences as Record<string, unknown>).opted_out, true)
  })
})

test('Workstream A — A10: Concurrent suppression-related preference update preserved on CAS retry', async () => {
  const T1 = '2026-12-21T08:11:00.000000+00:00'
  const T2 = '2026-12-21T08:11:02.000000+00:00'
  await runWithMockedSupabase({
    initialPrefs: { email_consent: true, stale_marker: 'from_t1' },
    initialUpdatedAt: T1,
    onLeadPatch: (patchIdx, _req, st) => {
      if (patchIdx === 1) {
        st.communication_preferences = { email_consent: true, do_not_contact: true, suppression_reason: 'user_stop' }
        st.updated_at = T2
        return { status: 200, bodyText: '[]' }
      }
      return undefined
    },
  }, async ({ submitFunnelQualification, leadPatches, state }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadPatches.length, 2)
    const retryPrefs = leadPatches[1].body.communication_preferences as Record<string, unknown>
    assert.equal(retryPrefs.do_not_contact, true)
    assert.equal(retryPrefs.suppression_reason, 'user_stop')
    assert.equal('stale_marker' in retryPrefs, false, 'Retry must rebuild from GET #2 rather than reusing attempt 1 merged object')
    assert.equal((state.communication_preferences as Record<string, unknown>).do_not_contact, true)
  })
})

test('Workstream A — A11: Read failure does not result in any preferences or fallback PATCH', async () => {
  await runWithMockedSupabase({
    initialPrefs: { email_consent: true },
    onLeadGet: () => ({ status: 500, bodyText: JSON.stringify({ message: `Failure with ${TEST_SERVICE_ROLE_KEY}` }) }),
  }, async ({ submitFunnelQualification, leadPatches, rpcStatusCalls, logs }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadPatches.length, 0)
    assert.equal(rpcStatusCalls.length, 1)
    assertNoSecretsInLogsOrErrors(logs)
  })
})

test('Workstream A — A12: CAS retry bounded to 1 retry; second conflict leaves newer preferences untouched', async () => {
  const T1 = '2026-12-21T08:12:00.000000+00:00'
  const T2 = '2026-12-21T08:12:01.000000+00:00'
  const T3 = '2026-12-21T08:12:02.000000+00:00'
  await runWithMockedSupabase({
    initialPrefs: { email_consent: true },
    initialUpdatedAt: T1,
    onLeadPatch: (patchIdx, _req, st) => {
      if (patchIdx === 1) {
        st.communication_preferences = { email_consent: true, opted_out: true }
        st.updated_at = T2
        return { status: 200, bodyText: '[]' }
      }
      if (patchIdx === 2) {
        st.communication_preferences = { email_consent: false, opted_out: true, newer_key: 'keep-t3' }
        st.updated_at = T3
        return { status: 200, bodyText: '[]' }
      }
      return undefined
    },
  }, async ({ submitFunnelQualification, leadGetUrls, leadPatches, state, logs }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadGetUrls.length, 2, 'Exactly 2 GET attempts (initial + 1 retry)')
    assert.equal(leadPatches.length, 2, 'Exactly 2 conditional PATCH attempts, no 3rd unconditional PATCH')
    assert.deepEqual(state.communication_preferences, { email_consent: false, opted_out: true, newer_key: 'keep-t3' })
    const serialized = logs.map((l) => JSON.stringify(l)).join('\n')
    assert.equal(serialized.includes('zero_rows_matched_or_rls'), true)
    assertNoSecretsInLogsOrErrors(logs)
  })
})

test('Workstream A — A13: Existing status RPC persistence remains intact when preferences cannot safely be merged', async () => {
  await runWithMockedSupabase({
    initialPrefs: null,
  }, async ({ submitFunnelQualification, rpcStatusCalls, leadPatches, state }) => {
    const res = await submitFunnelQualification({ service: 'Commercial rentals', budget: '₹20 lakh' })
    assert.equal(res.status, 201)
    assert.equal(leadPatches.length, 0, 'Zero fallback PATCH requests allowed')
    assert.equal(rpcStatusCalls.length, 1)
    assert.equal(rpcStatusCalls[0].body.requested_status, 'unqualified')
    assert.equal(state.status, 'unqualified')
  })
})

test('Workstream A — A14a: Exact microsecond +00:00 timestamp retention and URL encoding without false conflict', async () => {
  const exactTimestamp = '2026-12-21T08:15:30.123456+00:00'
  await runWithMockedSupabase({
    initialPrefs: { email_consent: true },
    initialUpdatedAt: exactTimestamp,
    rpcAdvancesTimestamp: exactTimestamp,
  }, async ({ submitFunnelQualification, leadGetUrls, leadPatches }) => {
    const res = await submitFunnelQualification()
    assert.equal(res.status, 201)
    assert.equal(leadGetUrls.length, 1)
    assert.equal(leadPatches.length, 1, 'Should succeed on attempt 1 without false CAS conflict')
    assert.ok(
      leadPatches[0].url.includes('updated_at=eq.2026-12-21T08%3A15%3A30.123456%2B00%3A00'),
      `Expected exact microsecond and %2B encoded timestamp in URL, got: ${leadPatches[0].url}`
    )
  })
})

test('Workstream A — A14b: Invalid unparseable updated_at prevents preferences PATCH without fallback', async () => {
  for (const badTs of ['not-a-timestamp', '   ']) {
    await runWithMockedSupabase({
      initialPrefs: { email_consent: true },
      initialUpdatedAt: badTs,
    }, async ({ submitFunnelQualification, leadPatches, state, logs }) => {
      const res = await submitFunnelQualification()
      assert.equal(res.status, 201)
      assert.equal(leadPatches.length, 0)
      assert.deepEqual(state.communication_preferences, { email_consent: true })
      const serialized = logs.map((l) => JSON.stringify(l)).join('\n')
      assert.equal(serialized.includes('lead_qualification_prefs_invalid_timestamp'), true)
      assertNoSecretsInLogsOrErrors(logs)
    })
  }
})

test('Workstream A — A15: Protected consent-key collision guard and qualification allowlist', () => {
  const mergeFn = (appModule as Record<string, unknown>).mergeQualificationCommunicationPreferences as
    | ((existing: unknown, qualInput: Record<string, unknown>) => { ok: boolean; merged?: Record<string, unknown> })
    | undefined

  assert.equal(typeof mergeFn, 'function', 'mergeQualificationCommunicationPreferences helper must be exported for allowlist verification')

  const result = mergeFn!(
    { email_consent: false, whatsapp_consent: true, opted_out: true, custom_pref: 'keep' },
    {
      service: 'Residential Luxury Villa',
      budget: '₹1.2 crore',
      location: 'Coimbatore',
      timeline: '30 days',
      recovery_score: 90,
      email_consent: true,
      whatsapp_consent: false,
      opted_out: false,
      unexpected_extra_field: 'must_not_copy',
    }
  )

  assert.equal(result.ok, true)
  assert.equal(result.merged?.email_consent, false)
  assert.equal(result.merged?.whatsapp_consent, true)
  assert.equal(result.merged?.opted_out, true)
  assert.equal(result.merged?.custom_pref, 'keep')
  assert.equal(result.merged?.service, 'Residential Luxury Villa')
  assert.equal(result.merged?.recovery_score, 90)
  assert.equal('unexpected_extra_field' in (result.merged ?? {}), false)
})

test('Workstream A — A16: Wrapper-supported PATCH failures (500, 409, 204 empty) stop without retry or secret leak', async () => {
  const failureResponses = [
    { status: 500, bodyText: JSON.stringify({ message: `DB error token=${TEST_SERVICE_ROLE_KEY}` }) },
    { status: 409, bodyText: JSON.stringify({ message: `Conflict header=Bearer ${TEST_USER_TOKEN}` }) },
    { status: 204, bodyText: '' },
  ]
  for (const failure of failureResponses) {
    await runWithMockedSupabase({
      initialPrefs: { email_consent: true },
      onLeadPatch: () => failure,
    }, async ({ submitFunnelQualification, leadGetUrls, leadPatches, logs }) => {
      const res = await submitFunnelQualification()
      assert.equal(res.status, 201)
      assert.equal(leadGetUrls.length, 1, 'Must not retry on failed PATCH outcome')
      assert.equal(leadPatches.length, 1, 'Must not issue fallback PATCH')
      const serialized = logs.map((l) => JSON.stringify(l)).join('\n')
      assert.equal(serialized.includes('lead_qualification_prefs_patch_failed'), true)
      assertNoSecretsInLogsOrErrors(logs)
    })
  }
})

test('Workstream A — A17: HTTP 200 non-array and malformed JSON PATCH responses stop without retry or secret leak', async () => {
  const badOkResponses = [
    { status: 200, bodyText: JSON.stringify({ ok: true }) },
    { status: 200, bodyText: JSON.stringify('unexpected-string') },
    { status: 200, bodyText: '{not-valid-json' },
  ]
  for (const badOk of badOkResponses) {
    await runWithMockedSupabase({
      initialPrefs: { email_consent: true },
      onLeadPatch: () => badOk,
    }, async ({ submitFunnelQualification, leadGetUrls, leadPatches, logs }) => {
      const res = await submitFunnelQualification()
      assert.equal(res.status, 201)
      assert.equal(leadGetUrls.length, 1, 'Must not retry on malformed/non-array 200 PATCH response')
      assert.equal(leadPatches.length, 1, 'Must not issue fallback PATCH')
      const serialized = logs.map((l) => JSON.stringify(l)).join('\n')
      assert.equal(serialized.includes('lead_qualification_prefs_patch_failed'), true)
      assertNoSecretsInLogsOrErrors(logs)
    })
  }
})
