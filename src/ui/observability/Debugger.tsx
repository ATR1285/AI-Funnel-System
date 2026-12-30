import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Activity, Blocks, ChevronRight, FlaskConical, Globe, History, LogOut, Network, Radio, Send, Workflow } from 'lucide-react'
import { debugApi } from './Entry'
import { journeys,label,presets } from './presets'

type Overview={summary:{source:string;total:number;errors:number;avg:number}[];provider:string;mirror:string;suites:string[];modes:string[];actions:{name:string;configured:boolean}[];busy:boolean}
type Row={name:string;id:string;source:string;time:number;ms:number;status:string;http?:number;count:number}
type Step={name:string;status:string;ms:number;input?:unknown;output?:unknown}
type Run=Row & {steps:Step[];input?:unknown;output?:unknown}
const nav=[
  {name:'Pipelines',icon:Workflow,mode:'lead'},
  {name:'Individual agents',icon:Network,mode:'business-analysis'},
  {name:'Website extraction',icon:Globe,mode:'website'},
  {name:'Module tests',icon:Blocks,mode:'agents_isolated.test.ts'},
  {name:'External actions',icon:Send,mode:'email'},
  {name:'Run history',icon:History,mode:''},
  {name:'Application logs',icon:Radio,mode:''}
]
function Json({value,title}:{value:unknown;title:string}){
  return <div className="ob-json"><b>{title}</b><pre>{JSON.stringify(value,null,2)??'No payload recorded'}</pre></div>
}
function Badge({status}:{status:string}){
  return <span className={'ob-badge '+status}>{label(status)}</span>
}
function Inspector({run}:{run:Run}){
  const [index,setIndex]=useState(-1)
  const step=run.steps[index]
  const result=run.output as {trace?:{node:string;status:string;detail:string}[];nextStep?:string}
  const expected=(run.input as {expectedNextStep?:string})?.expectedNextStep
  return <section className="ob-panel">
    <div className="ob-flex"><h2>{label(run.name)}</h2><Badge status={run.status}/><span>{run.ms} ms</span></div>
    <p>Trace {run.id} · {new Date(run.time).toLocaleString()}</p>
    {result?.nextStep && <p>Route <strong>{result.nextStep}</strong>{expected && ' · Expected '+expected}</p>}
    <div className="ob-flow">
      <button aria-pressed={index===-1} onClick={()=>setIndex(-1)}>Full run</button>
      {run.steps.map((s,i)=><button key={i} aria-pressed={index===i} onClick={()=>setIndex(i)}>
        {i+1}. {label(s.name)} <small>{s.ms} ms</small><Badge status={s.status}/>
      </button>)}
      {journeys[run.name]?.filter(name=>!run.steps.some(s=>s.name===name)).map(name=>
        <span key={name}>{label(name)}<small>{run.status==='running'?'Pending':result?.trace?.some(t=>t.node===name&&t.status==='skipped')?'Skipped':'Not reached'}</small></span>)}
    </div>
    {result?.trace?.length ? <details><summary>Routing decisions · {result.trace.length}</summary>
      {result.trace.map((t,i)=><p key={i}><strong>{label(t.node)}</strong> · {t.status} · {t.detail}</p>)}</details>:null}
    {run.source==='application' && <p>HTTP {run.http} · Only operational metadata is recorded for application traffic.</p>}
    <div className="ob-pair"><Json title={step?'Received by '+label(step.name):'Input'} value={step?step.input:run.input}/>
    <Json title={step?'Returned by '+label(step.name):'Result'} value={step?step.output:run.output}/></div>
  </section>
}

export default function Debugger(){
  const [tab,setTab]=useState(0)
  const [mode,setMode]=useState('lead')
  const [raw,setRaw]=useState(JSON.stringify(presets.lead,null,2))
  const [error,setError]=useState('')
  const [pending,setPending]=useState(false)
  const [id,setId]=useState('')
  const [search,setSearch]=useState('')
  const [offset,setOffset]=useState(0)
  const source=tab===6?'application':'sandbox'
  const overview=useQuery({queryKey:['obs-summary'],queryFn:()=>debugApi<Overview>('overview'),refetchInterval:5000,retry:false})
  const list=useQuery({queryKey:['obs-list',source,search,offset],queryFn:()=>debugApi<Row[]>('runs?source='+source+'&offset='+offset+'&q='+encodeURIComponent(search)),refetchInterval:5000,retry:false})
  const detail=useQuery({queryKey:['obs-run',id],queryFn:()=>debugApi<Run|null>('runs/'+id),enabled:!!id,refetchInterval:q=>q.state.data?.status==='running'?1000:false,retry:false})
  const info=overview.data
  function choose(value:string){
    setId('');setError('');setMode(value)
    setRaw(JSON.stringify(presets[value]??{message:'Buildicy sandbox test'},null,2))
  }
  async function submit(){
    setError('');setPending(true)
    try{
      const result=await debugApi<{id:string}>('runs',{name:mode,input:tab===3?{}:JSON.parse(raw)})
      setId(result.id)
      void list.refetch()
      void overview.refetch()
    }catch(e){setError((e as Error).message)}finally{setPending(false)}
  }
  if(!info) return <div className="obs-entry">{overview.error?.message || 'Connecting to debugger…'} <a href="/login">Return to login</a></div>
  const choices=[['lead','onboarding','recovery'],info.modes.slice(4),['website'],info.suites,info.actions.map(a=>a.name)][tab]
  const stats=info.summary.find(s=>s.source==='application')
  const sandbox=info.summary.find(s=>s.source==='sandbox')
  const blocked=tab===4&&!info.actions.find(a=>a.name===mode)?.configured
  const busy=pending||info.busy||detail.data?.status==='running'
  return <div className="obs-shell">
    <aside><div className="ob-logo"><Activity/> buildicy</div><small>OBSERVABILITY</small>
    {nav.map(({name,icon:Icon,mode},i)=><button key={name} aria-pressed={i===tab} onClick={()=>{setTab(i);choose(mode);setOffset(0);setSearch('')}}><Icon size={17}/>{name}</button>)}
    <button className="ob-exit" onClick={async()=>{await debugApi('logout',{});window.location.replace('/login')}}><LogOut size={17}/>Lock and exit</button></aside>
    <main>
      <header><div><small>DEVELOPER CONSOLE</small><h1>{nav[tab].name}</h1></div><strong><FlaskConical size={16}/> Sandbox</strong></header>
      <div className="ob-kpis">{[['API calls · 24h',stats?.total??0],['API failures',stats?.errors??0],['Mean latency',stats?stats.avg+' ms':'—'],['Test runs · 24h',sandbox?.total??0],['Test failures',sandbox?.errors??0]].map(([title,value])=><div key={title}><span>{title}</span><b>{value}</b></div>)}</div>
      <p>AI provider · {info.provider} &nbsp; / &nbsp; Storage · Local SQLite &nbsp; / &nbsp; Supabase mirror · {info.mirror} &nbsp; / &nbsp; Retention · 7 days</p>
      {choices && <section className="ob-panel">
        <div className="ob-flex"><h2>{tab===3?'Select a test suite':tab===4?'Send a real sandbox action':'Configure a run'}</h2>
        <select aria-label="Test selection" value={mode} onChange={e=>choose(e.target.value)}>{choices.map(v=><option key={v} value={v}>{label(v)}</option>)}</select></div>
        {journeys[mode] && <div className="ob-plan">{journeys[mode].map((n,i,items)=><span key={n}>{label(n)} {mode!=='lead' && i<items.length-1 && <ChevronRight size={14}/>}</span>)}</div>}
        <p>{['Agents run conditionally. Edit the test JSON and optional expectedNextStep or dna fields.','Test one agent using sandbox business data. Rule-based agents may not call AI.','Enter a public URL. Extracted content goes to Business Analysis, Business DNA and Funnel Strategy.','Runs one isolated automated suite with test fixtures. Provider delivery is checked separately.',
          blocked?'No dedicated destination configured. Set OBS_SANDBOX_'+mode.toUpperCase()+'_URL on the local API.':'This sends a real request to the configured sandbox receiver.'][tab]}</p>
        {tab!==3 && <><label>Input JSON · Use synthetic values only<textarea spellCheck={false} rows={tab===2||tab===4?5:9} value={raw} onChange={e=>setRaw(e.target.value)}/></label></>}
        <div className="ob-flex"><button className="ob-primary" disabled={busy||blocked} onClick={submit}>{busy?'Running…':tab===4?'Send real action':tab===3?'Run selected suite':'Run '+label(mode)}</button>
        {tab!==3 && <button onClick={()=>choose(mode)}>Reset input</button>}
        {error&&<span role="alert">{error}</span>}</div>
      </section>}
      {detail.data && id && <Inspector key={id} run={detail.data}/>}
      {(detail.error || list.error || overview.error) && <p role="alert">Connection lost. Results may be stale.</p>}
      <section className="ob-panel">
        <div className="ob-flex"><h2>{tab===6?'API activity':'Sandbox runs'}</h2><input aria-label="Search traces" placeholder="Search name, status or trace ID" value={search} onChange={e=>{setOffset(0);setSearch(e.target.value)}}/></div>
        <p>Refreshes every 5 seconds · Select a row to inspect</p>
        <div className="ob-table"><table><thead><tr>{['Time','Operation','Status','Duration','Steps','Trace ID'].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody>{list.data?.map(r=><tr key={r.id} onClick={()=>setId(r.id)} aria-selected={id===r.id}><td>{new Date(r.time).toLocaleString()}</td><td><button>{label(r.name)}</button></td><td><Badge status={r.status}/> {r.http}</td><td>{r.ms} ms</td><td>{r.count}</td><td>{r.id.slice(0,8)}</td></tr>)}</tbody></table></div>
        {!list.data?.length && <p>No matching runs recorded.</p>}
        <div className="ob-flex"><button disabled={!offset} onClick={()=>setOffset(offset-50)}>Previous</button><button disabled={list.data?.length!==50} onClick={()=>setOffset(offset+50)}>Next</button></div>
      </section>
    </main>
  </div>
}
