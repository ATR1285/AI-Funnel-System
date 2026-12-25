import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { businessDnaSchema, type BusinessDnaInput } from '../../packages/contracts/src/index.ts'
import type { AgentContext } from '../../packages/ai-agents/src/types.ts'

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url))
const DEMO_DNA_PATH = resolve(CURRENT_DIR, '../fixtures/demo-dna.json')

export interface BusinessDnaOverrides {
  business_profile?: Partial<BusinessDnaInput['business_profile']>
  services_and_products?: Partial<BusinessDnaInput['services_and_products']>
  website_extraction?: Partial<BusinessDnaInput['website_extraction']>
  documents?: BusinessDnaInput['documents']
  target_customer?: Partial<BusinessDnaInput['target_customer']>
  business_rules_and_restrictions?: Partial<BusinessDnaInput['business_rules_and_restrictions']>
  required_integrations?: Partial<BusinessDnaInput['required_integrations']>
  client_approved?: boolean
}

export interface MakeAgentContextOverrides
  extends Partial<Omit<AgentContext, 'workspaceId' | 'businessDna'>> {
  businessDna?: BusinessDnaInput
  dnaOverrides?: BusinessDnaOverrides
}

/**
 * Reads and validates the shared demo Business DNA JSON fixture against the
 * production Zod schema, optionally applying deep section overrides.
 */
export function loadDemoBusinessDna(overrides?: BusinessDnaOverrides): BusinessDnaInput {
  const raw = JSON.parse(readFileSync(DEMO_DNA_PATH, 'utf8')) as unknown
  const base = businessDnaSchema.parse(raw)
  if (!overrides) return base

  return businessDnaSchema.parse({
    ...base,
    ...overrides,
    business_profile: {
      ...base.business_profile,
      ...overrides.business_profile,
    },
    services_and_products: {
      ...base.services_and_products,
      ...overrides.services_and_products,
    },
    website_extraction: {
      ...base.website_extraction,
      ...overrides.website_extraction,
    },
    target_customer: {
      ...base.target_customer,
      ...overrides.target_customer,
    },
    business_rules_and_restrictions: {
      ...base.business_rules_and_restrictions,
      ...overrides.business_rules_and_restrictions,
    },
    required_integrations: {
      ...base.required_integrations,
      ...overrides.required_integrations,
    },
  })
}

/**
 * Constructs a schema-validated, workspace-consistent AgentContext for tests.
 */
export function makeAgentContext(
  workspaceId: string,
  overrides: MakeAgentContextOverrides = {}
): AgentContext {
  const { dnaOverrides, businessDna, ...ctxOverrides } = overrides
  const resolvedDna = businessDna
    ? businessDnaSchema.parse(businessDna)
    : loadDemoBusinessDna(dnaOverrides)

  return {
    workspaceId,
    model: 'gpt-4o-mini',
    businessDna: resolvedDna,
    dnaApproved: true,
    dnaVersion: 1,
    dnaWorkspaceId: workspaceId,
    dnaStatus: 'approved',
    ...ctxOverrides,
  }
}
