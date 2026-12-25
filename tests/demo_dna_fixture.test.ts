import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { businessDnaSchema } from '../packages/contracts/src/index.ts'
import { AgentPolicyError, assertAgentPolicy } from '../packages/ai-agents/src/index.ts'
import { loadDemoBusinessDna, makeAgentContext } from './helpers/agent-context.ts'

const currentDir = dirname(fileURLToPath(import.meta.url))

test('Demo Business DNA fixture passes businessDnaSchema and omits execution/approval metadata', () => {
  const rawText = readFileSync(resolve(currentDir, 'fixtures/demo-dna.json'), 'utf8')
  const rawJson = JSON.parse(rawText) as Record<string, unknown>

  for (const forbiddenKey of ['workspaceId', 'dnaApproved', 'dnaVersion', 'dnaWorkspaceId', 'dnaStatus', 'client_approved']) {
    assert.equal(Object.hasOwn(rawJson, forbiddenKey), false, `Fixture must not contain metadata key "${forbiddenKey}"`)
  }

  const parsed = businessDnaSchema.parse(rawJson)
  assert.equal(parsed.business_profile.business_name, 'Harborline Luxury Realty')
  assert.ok(parsed.services_and_products.offerings.length >= 1)
})

test('makeAgentContext returns workspace-consistent approved context accepted by assertAgentPolicy', () => {
  const dna = loadDemoBusinessDna()
  assert.equal(dna.business_profile.industry, 'Luxury Real Estate')

  const ctx = makeAgentContext('ws-demo-fixture')
  assert.equal(ctx.workspaceId, 'ws-demo-fixture')
  assert.equal(ctx.dnaWorkspaceId, 'ws-demo-fixture')
  assert.equal(ctx.dnaApproved, true)
  assert.equal(ctx.dnaVersion, 1)
  assert.ok(ctx.businessDna)

  assert.doesNotThrow(() => assertAgentPolicy('lead-qualification', ctx))
  assert.doesNotThrow(() => assertAgentPolicy('lead-scoring', ctx))
  assert.doesNotThrow(() => assertAgentPolicy('conversation-assistant', ctx))
})

test('assertAgentPolicy rejects unapproved, mismatched workspace, missing version, and missing Business DNA', () => {
  const validCtx = makeAgentContext('ws-guard-fixture')

  assert.throws(
    () => assertAgentPolicy('lead-qualification', { ...validCtx, dnaApproved: false }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_UNAPPROVED' && err.status === 409
  )

  assert.throws(
    () => assertAgentPolicy('lead-qualification', { ...validCtx, dnaWorkspaceId: 'ws-other' }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_WORKSPACE_MISMATCH' && err.status === 403
  )

  assert.throws(
    () => assertAgentPolicy('lead-qualification', { ...validCtx, dnaVersion: null }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_VERSION_MISSING' && err.status === 409
  )

  assert.throws(
    () => assertAgentPolicy('lead-qualification', { ...validCtx, businessDna: undefined }),
    (err: unknown) => err instanceof AgentPolicyError && err.code === 'DNA_MISSING' && err.status === 409
  )
})
