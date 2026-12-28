import { useState } from 'react'
import { api } from '../App'

export type Campaign = {
  id: string
  name: string
  direction: 'outbound' | 'inbound'
  objective: string
  channel: string
  status: string
  client_approved: boolean
  message_template: string
}

type DispatchResult = {
  delivery_mode: 'simulated' | 'queued'
  queued_count: number
  duplicate_count: number
  blocked_count: number
}

type JobCounts = Record<'pending' | 'running' | 'retry' | 'succeeded' | 'failed' | 'cancelled', number>

export function CampaignForm({ refresh }: { refresh: () => void }) {
  const [outbound, setOutbound] = useState(true)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  return (
    <form className="campaign-form" onSubmit={async event => {
      event.preventDefault()
      const form = event.currentTarget
      const fields = Object.fromEntries(new FormData(form))
      if (outbound && !String(fields.message_template ?? '').trim()) {
        setNotice('Enter a message for recipients.')
        return
      }
      setBusy(true)
      try {
        await api('/campaigns', { method: 'POST', body: JSON.stringify(fields) })
        form.reset()
        setOutbound(true)
        setNotice('Campaign created as draft.')
        refresh()
      } catch (error) {
        setNotice(error instanceof Error ? error.message : 'Failed to create campaign.')
      } finally {
        setBusy(false)
      }
    }}>
      <input required minLength={2} maxLength={160} name="name" aria-label="Campaign name" placeholder="Campaign name..." />
      <select name="direction" aria-label="Direction" value={outbound ? 'outbound' : 'inbound'} onChange={e => setOutbound(e.target.value === 'outbound')}>
        <option value="inbound">Inbound</option>
        <option value="outbound">Outbound (Requires Approval)</option>
      </select>
      <select name="channel" aria-label="Channel">
        <option value="whatsapp">WhatsApp</option>
        <option value="email">Email</option>
      </select>
      <input name="objective" maxLength={500} aria-label="Objective" placeholder="Objective..." />
      {outbound && <>
        <textarea required rows={2} maxLength={2000} name="message_template" aria-label="Campaign message" placeholder="Message to recipients. Use {{name}} for the lead’s name." />
        <small>Run Dispatch targets all eligible leads in this workspace once per campaign. The campaign name is the email subject.</small>
      </>}
      <button className="site-btn-primary" type="submit" disabled={busy}>Create Campaign</button>
      {notice && <small role="status">{notice}</small>}
    </form>
  )
}

export function CampaignCard({ campaign, workspaceId, refresh }: {
  campaign: Campaign
  workspaceId?: string
  refresh: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [counts, setCounts] = useState<JobCounts>()
  const active = campaign.status === 'active'
  const outbound = campaign.direction === 'outbound'
  const path = '/campaigns/' + encodeURIComponent(campaign.id)
  const headers = workspaceId ? { 'X-Workspace-Id': workspaceId } : undefined

  async function run(action: 'approve' | 'status' | 'dispatch' | 'jobs') {
    setBusy(true)
    setNotice('')
    setCounts(undefined)
    try {
      if (action === 'dispatch') {
        const result = await api<DispatchResult>(path + '/dispatch', { method: 'POST', headers })
        const label = result.delivery_mode === 'simulated' ? 'Simulated queue' : 'Campaign queue'
        setNotice(`${label} · ${result.queued_count} newly queued · ${result.duplicate_count} duplicates skipped · ${result.blocked_count} blocked`)
      } else if (action === 'jobs') {
        setCounts(await api<JobCounts>(path + '/jobs', { headers }))
      } else {
        await api(path + '/' + action, {
          method: 'POST', headers,
          body: action === 'status' ? JSON.stringify({ status: active ? 'paused' : 'active' }) : undefined,
        })
        refresh()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Campaign request failed.'
      setNotice(action === 'dispatch' ? message + ' Check jobs before retrying. Existing jobs will be skipped.' : message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="ws-manage-card campaign-card">
      <div>
        <div className="campaign-row">
          <span className="status-pill pill-purple">{campaign.direction}</span>
          <strong>{campaign.name}</strong>
          <span className={`status-pill ${active ? 'pill-green' : 'pill-amber'}`}>{campaign.status}</span>
        </div>
        <small>{campaign.channel} · {campaign.client_approved ? 'Approved' : 'Awaiting approval'}{campaign.objective && ' · ' + campaign.objective}</small>
        {outbound && <p>{campaign.message_template || 'This draft has no message. Create a new campaign with a message.'}</p>}
      </div>
      <div className="campaign-row">
        {!campaign.client_approved
          ? <button className="site-btn-primary" disabled={busy} onClick={() => run('approve')}>{workspaceId ? 'Approve & Activate' : 'Approve & Start'}</button>
          : <>
              <button className="secondary-button" disabled={busy} onClick={() => run('status')}>{active ? 'Pause' : 'Resume'}</button>
              {outbound && <>
                <button className="secondary-button" disabled={busy || !active || !campaign.message_template?.trim()} onClick={() => run('dispatch')}>Run Dispatch</button>
                <button className="secondary-button" disabled={busy} onClick={() => run('jobs')}>Check jobs</button>
              </>}
            </>}
      </div>
      {notice && <small role="status">{notice}</small>}
      {counts && <small role="status">{counts.pending} pending · {counts.running} running · {counts.retry} retrying · {counts.succeeded} succeeded · {counts.failed} failed · {counts.cancelled} cancelled</small>}
    </div>
  )
}
