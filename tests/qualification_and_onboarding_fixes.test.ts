import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateLeadWithBusinessDna } from '../packages/ai-core/src/dna-qualification.ts'
import { runOnboardingPipelineGraph, type AgentContext } from '../packages/ai-agents/src/index.ts'
import type { AIProvider, GenerateRequest, GenerateResult } from '../packages/ai-core/src/index.ts'
import type { BusinessDnaInput } from '../packages/contracts/src/index.ts'

const WS = 'ws-three-fixes'

const dna: BusinessDnaInput = {
  business_profile: {
    business_name: 'Lotus Homes',
    industry: 'Luxury Real Estate',
    location: 'Coimbatore',
    business_hours: '9am-6pm IST',
    timezone: 'Asia/Kolkata',
    brand_tone: 'Consultative',
  },
  services_and_products: {
    offerings: ['Villas'],
    minimum_budget: 8_000_000,
    currency: 'INR',
    pricing_notes: 'Starts at 80 lakh.',
  },
  website_extraction: {
    website_url: 'https://lotus.example',
    extracted_summary: 'Luxury villas in Coimbatore.',
    extraction_status: 'verified',
  },
  documents: [],
  target_customer: {
    ideal_customer_profile: 'Villa buyers',
    target_locations: ['Coimbatore'],
    disqualified_profiles: 'Commercial rentals',
  },
  business_rules_and_restrictions: {
    qualification_rules: ['Within 3 months'],
    ai_restrictions: ['Never invent pricing'],
    handover_triggers: ['Human requested'],
  },
  required_integrations: {
    whatsapp: true,
    meta_ads: false,
    calendar_provider: 'Calendly',
    booking_url: 'https://cal.com/lotus',
    crm_provider: 'HubSpot',
  },
  client_approved: true,
}

test('low-confidence AI qualified result is routed to needs_human_review', async () => {
  const lowConfProvider: AIProvider = {
    code: 'stub-low-conf',
    capabilities: () => ({ structuredOutput: true, toolCalling: false }),
    async generate<T>(req: GenerateRequest<T>): Promise<GenerateResult<T>> {
      return {
        output: req.outputSchema.parse({
          qualification_status: 'qualified',
          score: 90,
          score_breakdown: {
            budget_fit: 25,
            service_fit: 20,
            location_fit: 15,
            timeline_fit: 15,
            intent_signals: 10,
            completeness: 5,
          },
          confidence: 0.1,
          reasons: ['Looks like a villa inquiry'],
          missing_information: [],
          reasoning_summary: 'Low confidence model output.',
        }),
        provider: 'stub-low-conf',
        model: req.model,
        inputTokens: 10,
        outputTokens: 10,
        latencyMs: 1,
      }
    },
  }

  const res = await evaluateLeadWithBusinessDna({
    dnaResolution: { ok: true, workspaceId: WS, version: 1, dna },
    lead: {
      leadId: 'lead-lc-1',
      name: 'Priya',
      email: 'priya@example.com',
      serviceInquiry: 'Villas in Coimbatore',
      budgetText: '1 crore',
      location: 'Coimbatore',
      timelineText: '30 days',
      financingStatus: 'cash',
    },
    provider: lowConfProvider,
    model: 'gpt-4o-mini',
  })

  assert.equal(res.qualification_status, 'needs_human_review')
  assert.equal(res.db_classification, 'review')
  assert.ok(res.reasons.some(r => r.includes('0.65')))
})

test('onboarding graph forwards business-analysis industry into funnel-strategy', async () => {
  let funnelIndustryReceived: string | undefined
  const stubProvider: AIProvider = {
    code: 'stub-onboarding',
    capabilities: () => ({ structuredOutput: true, toolCalling: false }),
    async generate<T>(req: GenerateRequest<T>): Promise<GenerateResult<T>> {
      if (req.systemPrompt.includes('Business Analysis Agent')) {
        return {
          output: req.outputSchema.parse({
            business_name: 'Lotus Homes',
            industry: 'Luxury Real Estate',
            location: 'Coimbatore',
            business_hours: '9am-6pm IST',
            timezone: 'Asia/Kolkata',
            brand_tone: 'Consultative',
            extracted_summary: 'Villas in Coimbatore',
            offerings: ['Villas'],
            target_audience: 'Villa buyers',
            target_locations: ['Coimbatore'],
            pricing_notes: 'Starts at 80 lakh',
            suggested_questions: ['Budget?'],
            missing_information: [],
            conflicts: [],
            requires_client_approval: true,
            confidence: 0.9,
          }),
          provider: 'stub-onboarding',
          model: req.model,
          inputTokens: 10,
          outputTokens: 10,
          latencyMs: 1,
        }
      }
      funnelIndustryReceived = (req.input as { industry?: string }).industry
      return {
        output: req.outputSchema.parse({
          suggested_name: 'Lotus Villas Inbound',
          headline: 'Find Your Villa',
          description: 'Qualify villa buyers.',
          qualification_questions: ['Budget?'],
          follow_up_strategy: '24h nudge',
          handover_trigger: 'Human requested',
          requires_client_approval: false,
          confidence: 0.9,
        }),
        provider: 'stub-onboarding',
        model: req.model,
        inputTokens: 10,
        outputTokens: 10,
        latencyMs: 1,
      }
    },
  }

  const ctx: AgentContext = {
    workspaceId: WS,
    actorUserId: 'user-1',
    model: 'gpt-4o-mini',
    provider: stubProvider,
    businessDna: dna,
    dnaApproved: true,
    dnaVersion: 1,
    dnaWorkspaceId: WS,
    dnaStatus: 'approved',
  }

  const res = await runOnboardingPipelineGraph(ctx, {
    businessName: 'Lotus Homes',
    industry: 'General Business',
    websiteText: 'Luxury Villas in Coimbatore',
    funnelObjective: 'Qualify villa buyers',
    funnelDirection: 'inbound',
    funnelChannel: 'web_form',
  })

  assert.equal(funnelIndustryReceived, 'Luxury Real Estate')
  assert.ok(res.funnelStrategy)
})
