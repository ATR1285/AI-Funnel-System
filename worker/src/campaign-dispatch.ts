import { canProceedToFollowUp } from '../../packages/automations/src/index.ts'
import { hasChannelConsent } from './channel-consent.ts'
import type { CampaignItem } from './platform-routes.ts'
import { scheduleAction, type ScheduledActionRecord } from './scheduler.ts'
import { configured, supabaseRequest, supabaseServiceRequest, SupabaseHttpError, type PrivilegedEnv } from './supabase.ts'

type Channel = 'email' | 'whatsapp'
type Lead = {
  id: string
  name?: string
  email?: string | null
  email_normalized?: string | null
  phone?: string | null
  phone_normalized?: string | null
  whatsapp_number?: string | null
  company?: string
  stage?: string
  opt_out?: boolean
  communication_preferences?: Record<string, unknown> | null
}
type Suppression = { channel: string; contact_identifier: string }
type DemoStores = {
  leads: Lead[]
  suppressions: Suppression[]
  emails: { email_normalized: string }[]
  jobs: ScheduledActionRecord[]
}

// Each page has a stable ordering and the same workspace filter.
async function readPages<T>(env: PrivilegedEnv, path: string, token?: string): Promise<T[]> {
  const rows: T[] = []
  const limit = 500
  for (;;) {
    const url = `${path}&order=id.asc&limit=${limit}&offset=${rows.length}`
    const page = token === undefined
      ? await supabaseServiceRequest<T[]>(env, url)
      : await supabaseRequest<T[]>(env, token, url)
    rows.push(...page)
    if (page.length < limit) return rows
  }
}

export function campaignPhone(lead: Lead) {
  return lead.whatsapp_number?.trim() || lead.phone_normalized?.trim() || lead.phone?.trim() || ''
}

function normalize(value: string) {
  return value.includes('@') ? value.trim().toLowerCase() : value.replace(/\D/g, '')
}

export async function campaignSuppressions(env: PrivilegedEnv, workspaceId: string, channel: Channel, demo?: DemoStores) {
  const scope = 'workspace_id=eq.' + encodeURIComponent(workspaceId)
  const [rows, emails] = demo ? [demo.suppressions, demo.emails] : await Promise.all([
    readPages<Suppression>(env, `/rest/v1/suppression_list?select=channel,contact_identifier&${scope}&channel=in.(all,${channel})`),
    channel === 'email'
      ? readPages<{ email_normalized: string }>(env, `/rest/v1/email_suppressions?select=email_normalized&${scope}`)
      : [],
  ])
  const suppressed = new Set<string>()
  for (const row of rows) {
    if (row.channel === 'all' || row.channel === channel) suppressed.add(normalize(row.contact_identifier))
  }
  if (channel === 'email') for (const row of emails) suppressed.add(normalize(row.email_normalized))
  return suppressed
}

export function campaignBlockReason(lead: Lead, channel: Channel, suppressed: Set<string>) {
  const prefs = lead.communication_preferences
  const targets = channel === 'email'
    ? [lead.email_normalized ?? lead.email]
    : [lead.whatsapp_number, lead.phone_normalized, lead.phone]
  const identifiers = targets.map(value => normalize(value ?? '')).filter(Boolean)
  const policy = canProceedToFollowUp({
    channel,
    hasConsent: hasChannelConsent(channel, prefs),
    optedOut: lead.opt_out === true || prefs?.opted_out === true,
    suppressed: prefs?.suppressed === true || identifiers.some(value => suppressed.has(value)),
    leadLifecycleStage: lead.stage,
  })
  if (!policy.allowed) return policy.reasonCode
  if (!identifiers.length) return 'MISSING_CONTACT'
  return null
}

export async function queueCampaign(
  env: PrivilegedEnv, campaign: CampaignItem, token: string | undefined, demo?: DemoStores
) {
  const { id, workspace_id: workspaceId, channel } = campaign
  if (campaign.direction !== 'outbound' || (channel !== 'email' && channel !== 'whatsapp')) {
    throw new SupabaseHttpError('Only outbound email and WhatsApp campaigns can be dispatched.', 422, 'UNSUPPORTED_CAMPAIGN')
  }
  if (!campaign.client_approved) throw new SupabaseHttpError('Approve the campaign before dispatch.', 409, 'APPROVAL_REQUIRED')
  if (campaign.status !== 'active') throw new SupabaseHttpError('Activate the campaign before dispatch.', 409, 'CAMPAIGN_INACTIVE')
  if (!campaign.message_template?.trim()) throw new SupabaseHttpError('Create a campaign with a message before dispatch.', 422, 'MISSING_MESSAGE')
  if (Object.keys(campaign.audience_filter ?? {}).length || campaign.funnel_id) {
    throw new SupabaseHttpError('Targeted campaigns cannot be dispatched until their audience can be verified.', 422, 'UNSUPPORTED_AUDIENCE')
  }
  const [leads, suppressed] = await Promise.all([
    demo?.leads ?? readPages<Lead>(env, '/rest/v1/leads?select=id,name,company,opt_out,stage,email_normalized,phone_normalized,phone,whatsapp_number,communication_preferences&archived_at=is.null&workspace_id=eq.' + encodeURIComponent(workspaceId), token),
    campaignSuppressions(env, workspaceId, channel, demo),
  ])
  const blocked: Array<{ lead_id: string; reason_code: string }> = []
  const inserted: string[] = []
  const now = new Date().toISOString()
  const jobs = []
  for (const lead of leads) {
    const reason = campaignBlockReason(lead, channel, suppressed)
    if (reason) {
      blocked.push({ lead_id: lead.id, reason_code: reason })
      continue
    }
    const body = campaign.message_template.replace(/{{(name|company|email)}}/g, (_, field) =>
      field === 'name' ? lead.name ?? '' : field === 'company' ? lead.company ?? '' : lead.email_normalized ?? lead.email ?? ''
    ).trim()
    if (!body) {
      blocked.push({ lead_id: lead.id, reason_code: 'EMPTY_MESSAGE' })
      continue
    }
    jobs.push({
      workspace_id: workspaceId,
      action_type: channel === 'email' ? 'email_dispatch' as const : 'whatsapp_dispatch' as const,
      entity_type: 'lead', entity_id: lead.id,
      state: 'pending', run_at: now,
      idempotency_key: `campaign:${id}:${channel}:${lead.id}`,
      payload: { campaign_id: id, lead_id: lead.id, channel, subject: campaign.name, body },
    })
  }

  if (demo) {
    for (const job of jobs) {
      if (demo.jobs.some(row => row.workspace_id === workspaceId && row.idempotency_key === job.idempotency_key)) continue
      await scheduleAction(env, {
        workspaceId, actionType: job.action_type, entityType: job.entity_type, entityId: job.entity_id,
        runAt: now, idempotencyKey: job.idempotency_key, payload: job.payload,
      }, demo.jobs)
      inserted.push(job.entity_id)
    }
  } else {
    // The unique workspace/key constraint arbitrates concurrent dispatches. Never reset an existing job.
    for (let i = 0; i < jobs.length; i += 200) {
      const rows = await supabaseServiceRequest<Array<{ entity_id: string }>>(env,
        '/rest/v1/scheduled_actions?on_conflict=workspace_id,idempotency_key&select=entity_id', {
          method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
          body: JSON.stringify(jobs.slice(i, i + 200)),
        })
      for (const row of rows) inserted.push(row.entity_id)
    }
  }

  return {
    campaign_id: id, delivery_mode: demo ? 'simulated' : 'queued',
    dispatched_count: inserted.length, queued_count: inserted.length, lead_ids: inserted,
    duplicate_count: jobs.length - inserted.length, blocked_count: blocked.length, blocked,
  }
}

export async function campaignJobCounts(env: PrivilegedEnv, workspaceId: string, id: string, store: ScheduledActionRecord[]) {
  const rows = configured(env)
    ? await readPages<Pick<ScheduledActionRecord, 'state'>>(env,
        `/rest/v1/scheduled_actions?select=state&workspace_id=eq.${encodeURIComponent(workspaceId)}&payload->>campaign_id=eq.${encodeURIComponent(id)}`)
    : store.filter(row => row.workspace_id === workspaceId && row.payload.campaign_id === id)
  const counts = { pending: 0, retry: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 }
  for (const row of rows) counts[row.state]++
  return counts
}
