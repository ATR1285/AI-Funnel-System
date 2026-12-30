import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { z } from 'zod'
import * as agents from '../../../packages/ai-agents/src/index.ts'
import { businessDnaSchema } from '../../../packages/contracts/src/index.ts'
import { analyzeBusinessDna } from '../../../packages/platform/src/business-dna.ts'
import { createAIProvider, resolveAIProviderCredentials } from '../ai-provider.ts'
import { scrapeWebsiteContent } from '../website-scraper.ts'
import { active, type Run, type Store } from './store.ts'

export const suites = readdirSync('tests').filter(f=>/^[a-z0-9_]+\.test\.ts$/.test(f))
const schemas = {
  'lead-qualification': agents.leadQualificationInputSchema,
  'lead-scoring': agents.leadScoringInputSchema,
  'conversation-assistant': agents.conversationAssistantInputSchema,
  'booking-assistant': agents.bookingAssistantInputSchema,
  'follow-up-strategy': agents.followUpStrategyInputSchema,
  'no-show-recovery': agents.noShowRecoveryInputSchema,
  'business-analysis': agents.businessAnalysisInputSchema,
  'funnel-strategy': agents.funnelStrategyInputSchema,
}
export const modes = ['lead','onboarding','recovery','website',...Object.keys(schemas)]
export const actions = ['email','whatsapp','calendar','webhook']
export const endpoint = (name:string) => process.env['OBS_SANDBOX_'+name.toUpperCase()+'_URL']
// The demo worker does not load .env. Only the debugger needs the configured
// model and scraper. Never import application storage or delivery credentials.
function providerSettings() {
  const settings:Record<string,string>={}
  if(process.env.OBS_PASSWORD && process.env.DEMO_MODE==='true' && existsSync('.env')) {
    const local=parseEnv(readFileSync('.env','utf8'))
    for(const [key,value] of Object.entries(local)) {
      if(/^(AI_|SCRAPFLY_|OPENAI_|OPENROUTER_|ANTHROPIC_|GEMINI_|GROQ_)/.test(key) && value) settings[key]=value
    }
  }
  return {...settings,...process.env}
}
const config=providerSettings()
const credentials = () => resolveAIProviderCredentials(config)
export const providerName = () => credentials()?.kind ?? 'Unconfigured'
class Diagnostic extends Error {}

function suite(file:string,run:Run) {
  return new Promise(resolve => {
    execFile(process.execPath,['--import','tsx','--test','--test-reporter=tap','tests/'+file], {
      timeout:120000,windowsHide:true,maxBuffer:2_000_000,
      env:{ SystemRoot:process.env.SystemRoot, PATH:process.env.PATH, TEMP:process.env.TEMP, TMP:process.env.TMP, DEMO_MODE:'true',NODE_ENV:'test' }
    },(error, stdout) => {
      const counts = Object.fromEntries([...stdout.matchAll(/^# (tests|pass|fail|skipped|todo) (\d+)/gm)].map(m=>[m[1],Number(m[2])]))
      const cases = stdout.split(/\r?\n/).filter(line=>/^(not )?ok \d+ - /.test(line))
      if (error || counts.fail || !counts.tests) run.status='failed'
      else if (counts.skipped || counts.todo) run.status='skipped'
      resolve({counts,cases,exit:error?.killed?'Timeout':error?.code ?? 0})
    })
  })
}

async function dispatch(name:string,input:Record<string,unknown>,run:Run) {
  const url = endpoint(name)
  if (!url || new URL(url).protocol !== 'https:') throw new Diagnostic('Configure a dedicated HTTPS sandbox destination for this action.')
  const message = z.string().trim().min(1).max(1000).parse(input.message)
  const res = await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{'Content-Type':'application/json','Idempotency-Key':run.id},
    body:JSON.stringify({action:name,message,traceId:run.id,sandbox:true})})
  if (!res.ok) run.status='failed'
  return {http:res.status, accepted:res.ok, delivery:'Check the sandbox receiver for final delivery.'}
}

function sandboxDna(input:Record<string,unknown>,analysis?:agents.BusinessAnalysisOutput) {
  return businessDnaSchema.parse(input.dna ?? {
    business_profile:{business_name:analysis?.business_name || input.businessName || 'Sandbox Homes',industry:analysis?.industry || input.industry || 'Real estate',location:analysis?.location || 'Test market'},
    services_and_products:{offerings:analysis?.offerings.length ? analysis.offerings : [input.serviceInquiry || 'Villa'],minimum_budget:analysis?.minimum_budget ?? input.minimumBudget ?? 1000000,currency:analysis?.currency},
    website_extraction:{website_url:input.websiteUrl,extracted_summary:analysis?.extracted_summary,extraction_status:analysis?'extracted':'not_started'},
    target_customer:{ideal_customer_profile:analysis?.target_audience,target_locations:analysis?.target_locations},
    business_rules_and_restrictions:{},required_integrations:{},client_approved:true,
  })
}

async function execute(run:Run,store:Store) {
  const {name} = run
  const input = z.record(z.string(),z.unknown()).parse(run.input)
  if (suites.includes(name)) return suite(name,run)
  if (actions.includes(name)) return dispatch(name,input,run)
  const workspaceId = 'sandbox-'+run.id
  const creds = credentials()
  const ctx:agents.AgentContext = {
    workspaceId,dnaWorkspaceId:workspaceId,dnaVersion:1,dnaApproved:true,
    model:creds?.defaultModel ?? 'rules',provider:creds ? createAIProvider(config) : undefined,
    businessDna:sandboxDna(input)
  }
  ctx.dnaApproved = ctx.businessDna!.client_approved
  const requireProvider = () => {if(!ctx.provider) throw new Diagnostic('No AI provider configured. Check server credentials.')}
  if (name==='website') {
    const url = z.string().url().parse(input.websiteUrl)
    const start = Date.now()
    const site = await scrapeWebsiteContent(url,{SCRAPFLY_API_KEY:config.SCRAPFLY_API_KEY})
    const ok = site.ok && site.engine!=='fallback_preview' && !!site.text.trim()
    run.steps.push({name:'website-scraper',input:{url},output:site,status:ok?'passed':'failed',ms:Date.now()-start})
    store.save(run)
    if (!ok) throw new Diagnostic('No usable website content. Downstream agents stopped.')
    requireProvider()
    const analysis = await agents.executeAgent('business-analysis', {...ctx,businessDna:undefined,dnaApproved:false}, {
      businessName:String(input.businessName || site.siteName || new URL(url).hostname),websiteUrl:url,websiteText:site.text.slice(0,50000),
      headings:site.headings.slice(0,100),bookingLinks:site.bookingLinks.slice(0,30),structuredData:site.structuredData.slice(0,20)
    })
    if (analysis.validationStatus!=='validated') throw new Diagnostic('Business analysis did not return validated AI output.')
    const t=Date.now()
    const dna=sandboxDna({websiteUrl:url,businessName:input.businessName || site.siteName},analysis.output)
    const assessment=analyzeBusinessDna(dna)
    run.steps.push({name:'business-dna',status:'passed',ms:Date.now()-t,input:analysis.output,output:{dna,assessment}})
    store.save(run)
    return agents.executeAgent('funnel-strategy',{...ctx,businessDna:dna},{
      industry:dna.business_profile.industry,objective:String(input.funnelObjective || 'Capture qualified enquiries'),direction:'inbound',channel:'web_form'
    })
  }
  if(name!=='booking-assistant') requireProvider()
  const {dna,...payload}=input
  if (name==='lead') {
    const parsed=z.object({leadName:z.string().min(1),serviceInquiry:z.string(),optedOut:z.boolean().optional(),suppressed:z.boolean().optional()}).passthrough().parse(payload)
    const result=await agents.runLeadPipelineGraph(ctx,parsed)
    if(payload.expectedNextStep && payload.expectedNextStep!==result.nextStep) run.status='failed'
    return result
  }
  if(name==='onboarding') return agents.runOnboardingPipelineGraph(ctx,{
    ...agents.businessAnalysisInputSchema.parse(payload),
    funnelObjective:z.string().optional().parse(payload.funnelObjective),
    funnelDirection:agents.funnelStrategyInputSchema.shape.direction.optional().parse(payload.funnelDirection),
    funnelChannel:agents.funnelStrategyInputSchema.shape.channel.optional().parse(payload.funnelChannel)
  })
  if(name==='recovery') return agents.runRecoveryPipelineGraph(ctx,agents.noShowRecoveryInputSchema.passthrough().parse(payload))
  const agent=name as agents.AgentName
  return agents.executeAgent(agent,ctx,schemas[agent].parse(payload))
}

export async function start(run:Run,store:Store) {
  try {
    run.output = await active.run(run,()=>execute(run,store))
    const result = run.output as {validationStatus?:string;trace?:agents.AgentTraceStep[]}
    if(run.status==='running') run.status='passed'
    if(run.steps.some(s=>s.status==='failed') || result.validationStatus==='failed') run.status='failed'
    else if(run.status==='passed' && (result.validationStatus==='fallback'||run.steps.some(s=>s.status==='fallback'))) run.status='fallback'
    if(result.trace && !run.steps.length && run.status==='passed') run.status='skipped'
  } catch(error) {
    run.status='failed'
    run.output=error instanceof Diagnostic || error instanceof agents.AgentPolicyError ? error.message :
      error instanceof z.ZodError ? error.issues.map(i=>({field:i.path.join('.'),code:i.code})) :
      'Execution failed. Check provider connectivity, input and the last completed step.'
  }
  run.ms=Date.now()-run.time
  store.save(run)
}
