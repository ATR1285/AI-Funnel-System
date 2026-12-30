import { timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { deleteCookie,getCookie,setCookie } from 'hono/cookie'
import { bodyLimit } from 'hono/body-limit'
import { active,begin,digest,type Store } from './store.ts'
import { actions, endpoint, modes, providerName, start, suites } from './runner.ts'

const path='/api/v1/observability'
const cookie='buildicy_debug'
export function debuggerServer(store:Store,password:string) {
  const sessions=new Map<string,number>()
  const debug=new Hono().basePath(path)
  let busy=false
  let failures:number[]=[]
  debug.use('*',async(c,next)=>{
    c.header('Cache-Control','no-store')
    const origin=c.req.header('origin')
    const host=new URL(c.req.url).hostname
    if(!['localhost','127.0.0.1','[::1]'].includes(host) ||
       (origin && ![process.env.APP_ORIGIN || 'http://localhost:5173','http://127.0.0.1:5173'].includes(origin)) ||
       c.req.header('X-Buildicy-Debug')!=='1') return c.json({error:'Local access required'},403)
    if(c.req.path!==path+'/login' && (sessions.get(getCookie(c,cookie) || '') ?? 0)<=Date.now()) return c.json({error:'Unlock the debugger to continue.'},401)
    await next()
  })
  debug.use('*',bodyLimit({maxSize:100_000}))
  debug.post('/login',async c=>{
    failures=failures.filter(t=>t>Date.now()-60000)
    if(failures.length>=5) return c.json({error:'Try again in one minute.'},429)
    const supplied=(await c.req.json().catch(()=>null))?.password
    if(!password || typeof supplied!=='string' || !timingSafeEqual(digest(password),digest(supplied))){
      failures.push(Date.now())
      return c.json({error:'Incorrect debugger password.'},401)
    }
    const id=crypto.randomUUID()
    for(const [key,until] of sessions) if(until<=Date.now()) sessions.delete(key)
    sessions.set(id,Date.now()+3600_000)
    setCookie(c,cookie,id,{httpOnly:true,sameSite:'Strict',path,maxAge:3600})
    return c.json({ok:true})
  })
  debug.post('/logout',c=>{
    sessions.delete(getCookie(c,cookie) || '')
    deleteCookie(c,cookie,{path})
    return c.json({ok:true})
  })
  debug.get('/overview',c=>c.json({summary:store.summary(),mirror:store.mirror,provider:providerName(),suites,modes,actions:actions.map(name=>({name,configured:!!endpoint(name)})),busy}))
  debug.get('/runs',c=>c.json(store.list(c.req.query('source')==='application'?'application':'sandbox',(c.req.query('q')||'').slice(0,100),Math.max(0,parseInt(c.req.query('offset')||'0')||0))))
  debug.get('/runs/:id',c=>c.json(store.detail(c.req.param('id'))))
  debug.post('/runs',async c=>{
    const body=await c.req.json().catch(()=>null)
    if(!body || ![...suites,...modes,...actions].includes(body.name)) return c.json({error:'Unknown test'},400)
    if(!body.input || typeof body.input!=='object' || Array.isArray(body.input)) return c.json({error:'Enter a JSON object.'},400)
    if(busy) return c.json({error:'Another sandbox run is active.'},409)
    const run=begin(body.name,'sandbox',body.input)
    store.save(run)
    busy=true
    void start(run,store).catch(()=>console.error('Observability write failed')).finally(()=>{busy=false})
    return c.json({id:run.id},202)
  })
  return debug
}

export function monitor(store:Store,password:string,fetchApp:(request:Request)=>Response|Promise<Response>) {
  const debug=debuggerServer(store,password)
  return async(request:Request)=>{
    const url=new URL(request.url)
    if(url.pathname.startsWith(path)) return debug.fetch(request)
    const run=begin(request.method+' /api/v1/'+(url.pathname.split('/')[3]?.match(/^[a-z-]{1,32}$/)?.[0] ?? 'other'),'application')
    if (!request.headers.has('X-Request-Id')) request.headers.set('X-Request-Id',run.id)
    try {
      const response=await active.run(run,()=>fetchApp(request))
      run.http=response.status
      run.status=response.status>=400 || run.steps.some(s=>s.status==='failed')?'failed':run.steps.some(s=>s.status==='fallback')?'fallback':'passed'
      return response
    } finally {
      if(run.status==='running') run.status='failed'
      run.ms=Date.now()-run.time
      setImmediate(()=>{try{store.save(run)}catch{console.warn('Observability storage unavailable')}})
    }
  }
}
