import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { setAgentObserver } from '../../../packages/ai-agents/src/orchestration/observe.ts'

export type State = 'running' | 'passed' | 'failed' | 'fallback' | 'skipped'
export type Step = { name: string; status: State; ms: number; input?: unknown; output?: unknown }
export interface Run {
  id: string
  time: number
  source: 'sandbox' | 'application'
  name: string
  status: State
  ms: number
  steps: Step[]
  input?: unknown
  output?: unknown
  http?: number
}

export const active = new AsyncLocalStorage<Run>()
export function begin(name: string, source: Run['source'], input?: unknown): Run {
  return { id: crypto.randomUUID(), time: Date.now(), source, name, input, status: 'running', ms: 0, steps: [] }
}

const hidden = '[masked]'
export function clean(value: unknown, depth = 0, names: string[] = []): unknown {
  if (depth > 35) return hidden
  if (typeof value === 'string') return names.reduce((text,name)=>text.replaceAll(name,hidden),value)
    .replace(/\b(?:bearer\s+\S+|(?:sk-|sk_|sb_secret_|re_)[\w.-]{10,}|eyJ[\w.-]{20,})/gi, hidden)
    .replace(/[\w.+-]+@[\w.-]+\.\w+|\+?\d[\d ().-]{8,}\d/g, hidden)
    .replace(/(https?:\/\/[^?\s]+)\?[^\s]*/g, '$1')
    .replace(/(password|api[_-]?key|secret|token)\s*[:=]\s*\S+/gi, hidden)
  if (Array.isArray(value)) return value.map(item => clean(item, depth + 1,names))
  if (!value || typeof value !== 'object') return value
  const entries = Object.entries(value)
  return Object.fromEntries(entries.map(([key, v]) => {
    if (/password|secret|authorization|cookie|credential|api.?key|private.?key|service.role|email(s)?$|phone(s)?$|address|^(lead_?name|full_?name|contact_?name|first_?name|last_?name|name)$|(?<!input)(?<!output)(?<!budget)token/i.test(key)) return [key, hidden]
    return [key, clean(v, depth + 1,names)]
  }))
}

export function safeRun(run: Run): Run {
  const names = Object.entries(run.input ?? {}).filter(([key,v]) =>
    /^(lead_?name|full_?name|first_?name|last_?name|contact_?name|name)$/i.test(key) &&
    typeof v === 'string' && v.length > 1).map(([,v])=>String(v))
  const redact = (v:unknown) => clean(v,0,names)
  return {...run, input:redact(run.input), output:redact(run.output),
    steps:run.steps.map(step=>({...step,input:redact(step.input),output:redact(step.output)}))}
}

const week = 7 * 86400_000
export function mirrorConfig(env = process.env) {
  if (env.OBS_SUPABASE_URL || env.OBS_SUPABASE_SERVICE_ROLE_KEY) {
    return {url:env.OBS_SUPABASE_URL, key:env.OBS_SUPABASE_SERVICE_ROLE_KEY}
  }
  if (env.OBS_USE_PROJECT_SUPABASE === 'true' && existsSync('.env')) {
    const project = parseEnv(readFileSync('.env','utf8'))
    return {url:project.SUPABASE_URL, key:project.SUPABASE_SERVICE_ROLE_KEY}
  }
  return {}
}

export async function openStore(path?: string, remote: {url?:string; key?:string} = {}) {
  const { DatabaseSync } = await import('node:sqlite')
  if (!path) {
    const dir = join(tmpdir(), '.buildicy')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    path = join(dir, 'observability.sqlite')
  }
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS observability_runs (id TEXT PRIMARY KEY, time INTEGER, source TEXT, name TEXT, status TEXT, ms INTEGER, http INTEGER, body TEXT); CREATE INDEX IF NOT EXISTS obs_time ON observability_runs(time DESC)')
  const purge = () => db.prepare('DELETE FROM observability_runs WHERE time < ?').run(Date.now()-week)
  purge()
  db.exec("UPDATE observability_runs SET status='failed', body=json_set(body,'$.status','failed','$.output','Server restarted during run') WHERE status='running'")
  const timer = setInterval(purge, 60_000).unref()
  const url = remote.url?.replace(/\/+$/, '')
  const key = remote.key
  let mirror = url && key ? 'Pending' : 'Disabled'
  function save(run: Run) {
    const safe = safeRun(run)
    const body = JSON.stringify(safe)
    db.prepare('INSERT OR REPLACE INTO observability_runs VALUES (?,?,?,?,?,?,?,?)')
      .run(run.id,run.time,run.source,run.name,run.status,run.ms,run.http ?? null,body)
    if (url && key && run.status !== 'running') {
      void fetch(url + '/rest/v1/observability_runs', {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
        headers:{ apikey:key, ...(key.startsWith('sb_secret_') ? {} : {Authorization:'Bearer '+key}), 'Content-Type':'application/json' },
        body:JSON.stringify({ id:run.id, created_at:new Date(run.time), source:run.source, name:run.name, status:run.status, duration_ms:run.ms, payload:safe })
      }).then(r => { mirror = r.ok ? 'Connected' : r.status === 404 ? 'Table unavailable · check migration' : 'HTTP '+r.status }).catch(() => { mirror = 'Unavailable' })
    }
  }
  setAgentObserver(({name,input,result,failed,durationMs,model}) => {
    const run = active.getStore()
    if (!run) return
    const data = result as { validationStatus?: string; inputTokens?: number; outputTokens?: number } | undefined
    const status = failed ? 'failed' : data?.validationStatus === 'fallback' ? 'fallback' : 'passed'
    const metrics = { model, inputTokens:data?.inputTokens, outputTokens:data?.outputTokens }
    run.steps.push({name, ms:durationMs, status, ...(run.source === 'sandbox' ? {input,output:{...metrics,...data}} : {output:metrics})})
    if (run.source === 'sandbox') save(run)
  })
  return {
    save, get mirror(){ return mirror },
    close(){clearInterval(timer);setAgentObserver(undefined);db.close()},
    list(source:string, q:string, offset:number) {
      return db.prepare('SELECT id,time,source,name,status,ms,http,json_array_length(body,\'$.steps\') AS count FROM observability_runs WHERE time>=? AND source=? AND (name LIKE ? OR id LIKE ? OR status LIKE ?) ORDER BY time DESC LIMIT 50 OFFSET ?')
        .all(Date.now()-week,source,'%'+q+'%','%'+q+'%','%'+q+'%',offset)
    },
    detail(id:string) {
      const row = db.prepare('SELECT body FROM observability_runs WHERE id=? AND time>=?').get(id,Date.now()-week)
      return row ? JSON.parse(String(row.body)) : null
    },
    summary() {
      return db.prepare("SELECT source,count(*) AS total,sum(status='failed') AS errors,round(avg(ms)) AS avg FROM observability_runs WHERE time>=? GROUP BY source").all(Date.now()-86400_000)
    }
  }
}
export type Store = Awaited<ReturnType<typeof openStore>>
export const digest = (s:string) => createHash('sha256').update(s).digest()
