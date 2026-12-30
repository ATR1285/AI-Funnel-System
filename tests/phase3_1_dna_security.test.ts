import test from 'node:test'
import assert from 'node:assert/strict'
import app from '../worker/src/app.ts'
import {
  AgentPolicyError,
  assertAgentPolicy,
  executeAgent,
  runLeadPipelineGraph,
  type AgentContext,
} from '../packages/ai-agents/src/index.ts'

const demoEnv = { DEMO_MODE: 'true', APP_ORIGIN: 'http://localhost:5173' }
const adminHeaders = { Authorization: 'Bearer buildicy-session-admin-token', 'Content-Type': 'application/json' }

async function createIsolatedWorkspaceWithOwner(name: string, email: string) {
  const slug = `ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  const createWs = await app.request('/api/v1/admin/workspaces', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ name, slug, is_demo: false, package_code: 'growth' }),
  }, demoEnv)
  assert.equal(createWs.status, 201)
  const ws = (await createWs.json() as { data: { id: string; name: string } }).data

  const createOwner = await app.request(`/api/v1/admin/workspaces/${ws.id}/create-owner`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ email, name: `${name} Owner`, password: 'StrongPassword#123' }),
  }, demoEnv)
  assert.equal(createOwner.status, 201)

  const loginRes = await app.request('/api/v1/auth/sign-in', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'StrongPassword#123' }),
  }, demoEnv)
  assert.equal(loginRes.status, 200)
  const token = (await loginRes.json() as { data: { access_token: string } }).data.access_token
  const ownerHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

  return { ws, ownerHeaders }
}

function makeDnaPayload(businessName: string, offering: string, minBudget: number, location: string) {
  return {
    business_profile: {
      business_name: businessName,
      industry: 'Real Estate',
      location,
      business_hours: '9am-7pm',
      timezone: 'Asia/Kolkata',
      brand_tone: 'Consultative',
    },
    services_and_products: {
      offerings: [offering],
      minimum_budget: minBudget,
      currency: 'USD',
      pricing_notes: `Minimum budget ${minBudget}`,
    },
    website_extraction: { website_url: 'https://example.com', extracted_summary: offering, extraction_status: 'verified' as const },
    documents: [],
    target_customer: {
      ideal_customer_profile: `Buyers in ${location}`,
      target_locations: [location],
      disqualified_profiles: 'Low-budget rentals',
    },
    business_rules_and_restrictions: {
      qualification_rules: [`Minimum budget ${minBudget}`],
      ai_restrictions: ['Never invent prices'],
      handover_triggers: ['speak to human'],
    },
    required_integrations: { whatsapp: true, meta_ads: false, calendar_provider: 'Calendly', booking_url: 'https://cal.com/test', crm_provider: 'HubSpot' },
    client_approved: true,
  }
}

test('Phase 3.1 — Tests A, B, C, E: DNA v1 approval, pending v2 keeps v1 active, v2 approval transitions, and revocation fails closed', async () => {
  const { ws, ownerHeaders } = await createIsolatedWorkspaceWithOwner(
    'Phase 3.1 Alpha Realty',
    `alpha-${Date.now()}@example.com`
  )

  // Submit & approve DNA v1
  const v1Dna = makeDnaPayload('Alpha Realty v1', 'Luxury Villas', 1_000_000, 'Coimbatore')
  const putV1 = await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: ownerHeaders,
    body: JSON.stringify(v1Dna),
  }, demoEnv)
  assert.equal(putV1.status, 200)

  const approveV1 = await app.request(`/api/v1/admin/business-dna/${ws.id}/approve`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ notes: 'Approve v1' }),
  }, demoEnv)
  assert.equal(approveV1.status, 200)

  const leadRes = await app.request('/api/v1/leads', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      name: 'Rohan',
      email: `rohan-${Date.now()}@example.com`,
      service: 'Luxury Villas',
    }),
  }, demoEnv)
  assert.equal(leadRes.status, 201)
  const lead = (await leadRes.json() as { data: { id: string } }).data
  const messageRes = await app.request(`/api/v1/leads/${lead.id}/conversation/messages`, {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      sender_type: 'lead',
      content: 'What services do you offer?',
      review_state: 'approved',
    }),
  }, demoEnv)
  assert.equal(messageRes.status, 201)

  // Test A: Execute DNA-dependent agent -> receives v1
  const runV1 = await app.request('/api/v1/ai-agents/conversation-assistant/run', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      leadId: lead.id,
      input: { leadName: 'Rohan', latestMessage: 'What services do you offer?', channel: 'whatsapp' },
    }),
  }, demoEnv)
  assert.equal(runV1.status, 201)
  const execV1 = (await runV1.json() as { data: { id: string; dnaVersion: number; output: { reply_text: string } } }).data
  assert.equal(execV1.dnaVersion, 1)
  assert.ok(execV1.output.reply_text.includes('Alpha Realty v1') || execV1.output.reply_text.includes('Luxury Villas'))

  // Test B: Client submits updated DNA v2 (keeping approved rules locked) -> AI MUST still use v1
  const v2Dna = makeDnaPayload('Alpha Realty v2 PENDING', 'Skyline Penthouses', 2_500_000, 'Chennai')
  v2Dna.business_rules_and_restrictions = v1Dna.business_rules_and_restrictions
  const putV2 = await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: ownerHeaders,
    body: JSON.stringify(v2Dna),
  }, demoEnv)
  assert.equal(putV2.status, 200)
  assert.equal((await putV2.json() as { data: { status: string } }).data.status, 'submitted_for_review')

  const runPendingV2 = await app.request('/api/v1/ai-agents/conversation-assistant/run', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      leadId: lead.id,
      input: { leadName: 'Rohan', latestMessage: 'What services do you offer?', channel: 'whatsapp' },
    }),
  }, demoEnv)
  assert.equal(runPendingV2.status, 201)
  const execPending = (await runPendingV2.json() as { data: { id: string; dnaVersion: number; output: { reply_text: string } } }).data
  assert.equal(execPending.dnaVersion, 1, 'Pending v2 must not be used before admin approval')
  assert.ok(!execPending.output.reply_text.includes('Skyline Penthouses'), 'Pending v2 offering must not leak into AI response')

  // Test C: Admin approves v2 -> new execution uses v2, old execution still references v1
  const approveV2 = await app.request(`/api/v1/admin/business-dna/${ws.id}/approve`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ notes: 'Approve v2' }),
  }, demoEnv)
  assert.equal(approveV2.status, 200)

  const runV2 = await app.request('/api/v1/ai-agents/conversation-assistant/run', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      leadId: lead.id,
      input: { leadName: 'Rohan', latestMessage: 'What services do you offer?', channel: 'whatsapp' },
    }),
  }, demoEnv)
  assert.equal(runV2.status, 201)
  const execV2 = (await runV2.json() as { data: { id: string; dnaVersion: number; output: { reply_text: string } } }).data
  assert.equal(execV2.dnaVersion, 2)
  assert.ok(execV2.output.reply_text.includes('Alpha Realty v2 PENDING') || execV2.output.reply_text.includes('Skyline Penthouses'))

  const histRes = await app.request('/api/v1/ai-agents/executions', { headers: ownerHeaders }, demoEnv)
  assert.equal(histRes.status, 200)
  const hist = (await histRes.json() as { data: Array<{ id: string; dnaVersion: number }> }).data
  assert.equal(hist.find(e => e.id === execV1.id)?.dnaVersion, 1)
  assert.equal(hist.find(e => e.id === execV2.id)?.dnaVersion, 2)

  // Test E: Admin revokes approval (request-changes) -> fails closed with HTTP 409
  const revokeRes = await app.request(`/api/v1/admin/business-dna/${ws.id}/request-changes`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ notes: 'Revoking approval due to outdated pricing' }),
  }, demoEnv)
  assert.equal(revokeRes.status, 200)

  const afterRevoke = await app.request('/api/v1/ai-agents/lead-qualification/run', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ input: { leadName: 'Rohan', budgetNumeric: 3_000_000 } }),
  }, demoEnv)
  assert.equal(afterRevoke.status, 409)
  const revokeErr = await afterRevoke.json() as { error: { code: string } }
  assert.equal(revokeErr.error.code, 'DNA_REVOKED')
})

test('Phase 3.1 — Tests D & I: Missing/pending DNA & controlled API error handling (single-agent + pipeline)', async () => {
  const { ownerHeaders } = await createIsolatedWorkspaceWithOwner(
    'Phase 3.1 No-DNA Studio',
    `nodna-${Date.now()}@example.com`
  )

  // Test D & I (Missing DNA): single-agent returns 409 DNA_MISSING
  const singleMissing = await app.request('/api/v1/ai-agents/lead-qualification/run', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ input: { leadName: 'Test', budgetNumeric: 2_000_000 } }),
  }, demoEnv)
  assert.equal(singleMissing.status, 409)
  assert.equal((await singleMissing.json() as { error: { code: string } }).error.code, 'DNA_MISSING')

  // Pipeline returns 409 DNA_MISSING
  const pipeMissing = await app.request('/api/v1/ai-agents/pipeline/run', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ pipelineType: 'lead', leadName: 'Test', budgetNumeric: 2_000_000 }),
  }, demoEnv)
  assert.equal(pipeMissing.status, 409)
  assert.equal((await pipeMissing.json() as { error: { code: string } }).error.code, 'DNA_MISSING')

  // Pending DNA (never approved yet) -> still fails closed with 409
  const putDraft = await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: ownerHeaders,
    body: JSON.stringify(makeDnaPayload('Pending Studio', 'Branding', 50_000, 'Bengaluru')),
  }, demoEnv)
  assert.equal(putDraft.status, 200)

  const singlePending = await app.request('/api/v1/ai-agents/funnel-strategy/run', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({ input: { objective: 'Inbound leads' } }),
  }, demoEnv)
  assert.equal(singlePending.status, 409)
  assert.equal((await singlePending.json() as { error: { code: string } }).error.code, 'DNA_MISSING')
})

test('Phase 3.1 — Test F: Policy guardrails reject undefined DNA, missing version, unapproved, revoked, and workspace mismatch', async () => {
  const validDna = makeDnaPayload('Guardrail Co', 'Consulting', 100_000, 'Mumbai')
  const validCtx: AgentContext = {
    workspaceId: 'ws-guard-a',
    actorUserId: 'user-1',
    model: 'gpt-4o-mini',
    businessDna: validDna,
    dnaApproved: true,
    dnaVersion: 1,
    dnaWorkspaceId: 'ws-guard-a',
    dnaStatus: 'approved',
  }

  // Valid passes
  assert.doesNotThrow(() => assertAgentPolicy('lead-qualification', validCtx))

  // Undefined Business DNA -> DNA_MISSING
  assert.throws(
    () => assertAgentPolicy('lead-qualification', { ...validCtx, businessDna: undefined }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_MISSING' && err.status === 409
  )

  // Missing DNA version -> DNA_VERSION_MISSING
  assert.throws(
    () => assertAgentPolicy('conversation-assistant', { ...validCtx, dnaVersion: null }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_VERSION_MISSING' && err.status === 409
  )

  // Unapproved DNA -> DNA_UNAPPROVED
  assert.throws(
    () => assertAgentPolicy('funnel-strategy', { ...validCtx, dnaApproved: false }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_UNAPPROVED' && err.status === 409
  )

  // Revoked DNA -> DNA_REVOKED
  assert.throws(
    () => assertAgentPolicy('booking-assistant', { ...validCtx, dnaStatus: 'changes_requested' }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_REVOKED' && err.status === 409
  )

  // Wrong workspace DNA -> DNA_WORKSPACE_MISMATCH (403)
  assert.throws(
    () => assertAgentPolicy('no-show-recovery', { ...validCtx, dnaWorkspaceId: 'ws-guard-b' }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_WORKSPACE_MISMATCH' && err.status === 403
  )

  // Also ensure executeAgent rejects undefined DNA
  await assert.rejects(
    () => executeAgent('lead-qualification', { workspaceId: 'ws-guard-a', model: 'gpt-4o-mini', dnaApproved: true }, { leadName: 'Test' }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_MISSING'
  )
})

test('Phase 3.1 — Tests G & H: Cross-workspace isolation & pipeline DNA version consistency', async () => {
  const wsA = await createIsolatedWorkspaceWithOwner('Workspace A', `wsa-${Date.now()}@example.com`)
  const wsB = await createIsolatedWorkspaceWithOwner('Workspace B', `wsb-${Date.now()}@example.com`)

  await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: wsA.ownerHeaders,
    body: JSON.stringify(makeDnaPayload('Alpha Clinic', 'Implants', 5_000, 'Coimbatore')),
  }, demoEnv)
  await app.request(`/api/v1/admin/business-dna/${wsA.ws.id}/approve`, { method: 'POST', headers: adminHeaders, body: '{}' }, demoEnv)

  await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: wsB.ownerHeaders,
    body: JSON.stringify(makeDnaPayload('Beta Solar', 'Rooftop Solar', 25_000, 'Pune')),
  }, demoEnv)
  await app.request(`/api/v1/admin/business-dna/${wsB.ws.id}/approve`, { method: 'POST', headers: adminHeaders, body: '{}' }, demoEnv)

  // Test G: Workspace A cannot forge Workspace B context via header or body
  const spoofHeader = await app.request('/api/v1/ai-agents/lead-qualification/run', {
    method: 'POST',
    headers: { ...wsA.ownerHeaders, 'X-Workspace-Id': wsB.ws.id },
    body: JSON.stringify({ input: { leadName: 'Test', budgetNumeric: 30_000 } }),
  }, demoEnv)
  assert.equal(spoofHeader.status, 403)

  const spoofBody = await app.request('/api/v1/ai-agents/pipeline/run', {
    method: 'POST',
    headers: wsA.ownerHeaders,
    body: JSON.stringify({ workspaceId: wsB.ws.id, pipelineType: 'lead', leadName: 'Test', budgetNumeric: 30_000 }),
  }, demoEnv)
  assert.equal(spoofBody.status, 403)

  // Test H: Pipeline runs with pinned v1 context and keeps v1 consistent across all nodes even if v2 is submitted
  const pinnedCtx: AgentContext = {
    workspaceId: wsA.ws.id,
    actorUserId: 'owner-a',
    model: 'gpt-4o-mini',
    businessDna: makeDnaPayload('Alpha Clinic', 'Implants', 5_000, 'Coimbatore'),
    dnaApproved: true,
    dnaVersion: 1,
    dnaWorkspaceId: wsA.ws.id,
    dnaStatus: 'approved',
  }
  const pipePromise = runLeadPipelineGraph(pinnedCtx, {
    leadName: 'Kiran',
    serviceInquiry: 'Implants $10k',
    budgetNumeric: 10_000,
    minimumBudget: 5_000,
    timelineDays: 14,
    bookingMode: 'manual',
    requestedSlot: 'Monday 10am',
  })
  // Simulate concurrent pending v2 submission while pipeline is running
  await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: wsA.ownerHeaders,
    body: JSON.stringify(makeDnaPayload('Alpha Clinic v2 PENDING', 'Veneers', 50_000, 'Delhi')),
  }, demoEnv)

  const pipeResult = await pipePromise
  assert.equal(pinnedCtx.dnaVersion, 1)
  assert.equal(pinnedCtx.businessDna?.business_profile.business_name, 'Alpha Clinic')
  assert.equal(pipeResult.qualification?.classification, 'qualified')
  assert.equal(pipeResult.nextStep, 'booking')
  assert.ok(!pipeResult.conversation?.reply_text.includes('Alpha Clinic v2 PENDING'))
})

test('Phase 3.1 — Two-workspace Business DNA isolation keeps rules, restrictions, and handover triggers strictly separated', async () => {
  const stamp = Date.now()
  const tenantA = await createIsolatedWorkspaceWithOwner('Isolation Tenant A', `iso-a-${stamp}@example.com`)
  const tenantB = await createIsolatedWorkspaceWithOwner('Isolation Tenant B', `iso-b-${stamp}@example.com`)

  const dnaA = makeDnaPayload('Tenant A Clinic', 'Dental Implants', 50_000, 'Chennai')
  dnaA.business_rules_and_restrictions = {
    qualification_rules: ['Tenant A only: Minimum treatment budget 50k INR'],
    ai_restrictions: ['Tenant A only: Never give medical diagnoses'],
    handover_triggers: ['Tenant A only: Patient asks for surgeon callback'],
  }

  const dnaB = makeDnaPayload('Tenant B Realty', 'Seafront Villas', 2_500_000, 'Dubai')
  dnaB.business_rules_and_restrictions = {
    qualification_rules: ['Tenant B only: Cash buyers above $2.5M'],
    ai_restrictions: ['Tenant B only: Never share off-market deed numbers'],
    handover_triggers: ['Tenant B only: Institutional bulk purchase'],
  }

  const putA = await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: tenantA.ownerHeaders,
    body: JSON.stringify(dnaA),
  }, demoEnv)
  assert.equal(putA.status, 200)

  const putB = await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: tenantB.ownerHeaders,
    body: JSON.stringify(dnaB),
  }, demoEnv)
  assert.equal(putB.status, 200)

  // Tenant A attempting to read Tenant B's DNA must be denied 403
  const crossGetA = await app.request(`/api/v1/business-dna?workspace_id=${tenantB.ws.id}`, {
    method: 'GET',
    headers: { ...tenantA.ownerHeaders, 'X-Workspace-Id': tenantB.ws.id },
  }, demoEnv)
  assert.equal(crossGetA.status, 403)

  // Tenant A attempting to overwrite Tenant B's DNA must be denied 403
  const crossPutA = await app.request(`/api/v1/business-dna?workspace_id=${tenantB.ws.id}`, {
    method: 'PUT',
    headers: { ...tenantA.ownerHeaders, 'X-Workspace-Id': tenantB.ws.id },
    body: JSON.stringify(dnaA),
  }, demoEnv)
  assert.equal(crossPutA.status, 403)

  // Each tenant reads only its own exact rules, restrictions, and handover triggers
  const getA = await app.request('/api/v1/business-dna', {
    method: 'GET',
    headers: tenantA.ownerHeaders,
  }, demoEnv)
  assert.equal(getA.status, 200)
  const bodyA = (await getA.json()) as { data: { dna: typeof dnaA } }
  assert.deepEqual(bodyA.data.dna.business_rules_and_restrictions.qualification_rules, dnaA.business_rules_and_restrictions.qualification_rules)
  assert.deepEqual(bodyA.data.dna.business_rules_and_restrictions.ai_restrictions, dnaA.business_rules_and_restrictions.ai_restrictions)
  assert.deepEqual(bodyA.data.dna.business_rules_and_restrictions.handover_triggers, dnaA.business_rules_and_restrictions.handover_triggers)

  const getB = await app.request('/api/v1/business-dna', {
    method: 'GET',
    headers: tenantB.ownerHeaders,
  }, demoEnv)
  assert.equal(getB.status, 200)
  const bodyB = (await getB.json()) as { data: { dna: typeof dnaB } }
  assert.deepEqual(bodyB.data.dna.business_rules_and_restrictions.qualification_rules, dnaB.business_rules_and_restrictions.qualification_rules)
  assert.deepEqual(bodyB.data.dna.business_rules_and_restrictions.ai_restrictions, dnaB.business_rules_and_restrictions.ai_restrictions)
  assert.deepEqual(bodyB.data.dna.business_rules_and_restrictions.handover_triggers, dnaB.business_rules_and_restrictions.handover_triggers)
})

test('Phase 3.1 — Brand-new workspace starts with empty Business DNA (no leaked demo documents or rules)', async () => {
  const stamp = Date.now()
  const fresh = await createIsolatedWorkspaceWithOwner('Fresh Blank Tenant', `fresh-${stamp}@example.com`)
  const res = await app.request('/api/v1/business-dna', {
    method: 'GET',
    headers: fresh.ownerHeaders,
  }, demoEnv)
  assert.equal(res.status, 200)
  const body = (await res.json()) as {
    data: {
      status: string
      completeness_score: number
      dna: {
        business_profile: { business_name: string }
        documents: unknown[]
        services_and_products: { offerings: unknown[] }
        business_rules_and_restrictions: {
          qualification_rules: unknown[]
          ai_restrictions: unknown[]
          handover_triggers: unknown[]
        }
      }
    }
  }
  assert.equal(body.data.status, 'draft')
  assert.equal(body.data.completeness_score, 0)
  assert.equal(body.data.dna.business_profile.business_name, 'Fresh Blank Tenant')
  assert.deepEqual(body.data.dna.documents, [])
  assert.deepEqual(body.data.dna.services_and_products.offerings, [])
  assert.deepEqual(body.data.dna.business_rules_and_restrictions.qualification_rules, [])
  assert.deepEqual(body.data.dna.business_rules_and_restrictions.ai_restrictions, [])
  assert.deepEqual(body.data.dna.business_rules_and_restrictions.handover_triggers, [])
  assert.ok(!JSON.stringify(body.data.dna).includes('Prestige'), 'Demo seed data must never leak into a new workspace')
})

test('Phase 3.1 — Direct client PUT cannot alter approved business rules, restrictions, or handover triggers (409)', async () => {
  const stamp = Date.now()
  const { ws, ownerHeaders } = await createIsolatedWorkspaceWithOwner('Locked Rules Tenant', `locked-${stamp}@example.com`)
  const approvedDna = makeDnaPayload('Locked Rules Biz', 'Consulting', 100_000, 'Mumbai')
  approvedDna.business_rules_and_restrictions = {
    qualification_rules: ['Min 100k budget'],
    ai_restrictions: ['Never promise ROI guarantees'],
    handover_triggers: ['custom NDA'],
  }

  const saveDraft = await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: ownerHeaders,
    body: JSON.stringify(approvedDna),
  }, demoEnv)
  assert.equal(saveDraft.status, 200)

  const approveRes = await app.request(`/api/v1/admin/business-dna/${ws.id}/approve`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ notes: 'Approved for live' }),
  }, demoEnv)
  assert.equal(approveRes.status, 200)

  // Client attempts direct PUT modifying approved rules -> 409 APPROVED_RULES_LOCKED
  const tampered = structuredClone(approvedDna)
  tampered.business_rules_and_restrictions.ai_restrictions = []
  const tamperRes = await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: ownerHeaders,
    body: JSON.stringify(tampered),
  }, demoEnv)
  assert.equal(tamperRes.status, 409)
  const tamperJson = (await tamperRes.json()) as { error: { code: string } }
  assert.equal(tamperJson.error.code, 'APPROVED_RULES_LOCKED')

  // Two-save bypass attempt: first flip status to draft with unchanged rules, then try altering rules -> STILL 409
  const draftUnchanged = await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: ownerHeaders,
    body: JSON.stringify({ ...approvedDna, client_approved: false }),
  }, demoEnv)
  assert.equal(draftUnchanged.status, 200)
  const bypassRes = await app.request('/api/v1/business-dna', {
    method: 'PUT',
    headers: ownerHeaders,
    body: JSON.stringify({ ...tampered, client_approved: false }),
  }, demoEnv)
  assert.equal(bypassRes.status, 409, 'Two-save draft transition must not bypass approved-rules lock')

  // Tenant handover trigger deterministically routes pipeline to human_handover
  const ctx: AgentContext = {
    workspaceId: ws.id,
    dnaWorkspaceId: ws.id,
    model: 'gpt-4o-mini',
    dnaApproved: true,
    dnaVersion: 1,
    businessDna: approvedDna,
  }
  const pipeRes = await runLeadPipelineGraph(ctx, {
    leadName: 'Enterprise Buyer',
    serviceInquiry: 'We need a custom NDA before sharing requirements',
    channel: 'whatsapp',
  })
  assert.equal(pipeRes.nextStep, 'human_handover')
  assert.equal(pipeRes.handoverDecision?.allowed, true)
  assert.equal(pipeRes.handoverDecision?.metadata?.trigger, 'custom NDA')
})
