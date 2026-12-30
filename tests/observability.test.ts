import test from 'node:test'
import assert from 'node:assert/strict'
import { active, begin, openStore, safeRun } from '../worker/src/observability/store.ts'
import { debuggerServer, monitor } from '../worker/src/observability/server.ts'
import { start } from '../worker/src/observability/runner.ts'
import { observed } from '../packages/ai-agents/src/orchestration/observe.ts'

const base='http://localhost/api/v1/observability/'
const headers={'Content-Type':'application/json','X-Buildicy-Debug':'1'}
test('Supabase receives one sanitized row per finished run including nested steps',async t=>{
  const store=await openStore(':memory:',{url:'https://example.invalid/',key:'sb_secret_test'})
  t.after(()=>store.close())
  const send=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:201}))
  const run=begin('lead','sandbox',{leadName:'Test Person'})
  store.save(run)
  assert.equal(send.mock.callCount(),0)
  run.steps.push({name:'lead-scoring',status:'passed',ms:3,output:{score:87,email:'test@example.org'}})
  run.status='passed'
  store.save(run)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(send.mock.callCount(),1)
  const [url,options]=send.mock.calls[0].arguments
  assert.equal(url,'https://example.invalid/rest/v1/observability_runs')
  assert.equal(options.headers.apikey,'sb_secret_test')
  assert.equal(options.headers.Authorization,undefined)
  assert.doesNotMatch(options.body,/Test Person|test@example.org/)
  assert.equal(JSON.parse(options.body).payload.steps[0].output.score,87)
  assert.equal(store.mirror,'Connected')
})
test('debugger requires a server session and rejects cross-site requests, arbitrary commands and replay after logout',async t=>{
  const store=await openStore(':memory:')
  t.after(()=>store.close())
  const app=debuggerServer(store,'test-pass')
  const login={method:'POST',headers,body:JSON.stringify({password:'test-pass'})}
  assert.equal((await app.request(base+'overview',{headers})).status,401)
  assert.equal((await app.request(base+'login',{...login,headers:{...headers,origin:'https://unknown.example'}})).status,403)
  assert.equal((await app.request(base+'login',{...login,body:'{}'})).status,401)
  const result=await app.request(base+'login',login)
  assert.equal(result.status,200)
  const cookie=result.headers.get('set-cookie')!
  assert.match(cookie,/HttpOnly/i)
  const auth={...headers,cookie:cookie.split(';')[0]}
  assert.equal((await app.request(base+'overview',{headers:auth})).status,200)
  assert.equal((await app.request(base+'runs',{...login,headers:auth,body:JSON.stringify({name:'../bad.test.ts'})})).status,400)
  await app.request(base+'logout',{...login,headers:auth})
  assert.equal((await app.request(base+'overview',{headers:auth})).status,401)
})

test('mask contact details, credentials and echoed names while preserving usage',()=>{
  const run=begin('lead','sandbox',{leadName:'Test Person',email:'someone@example.com',apiKey:'secretvalue',phone:'+19876543210'})
  run.output={reply:'Hello Test Person, someone@example.com',nested:{password:'supersecret'},inputTokens:34}
  const body=JSON.stringify(safeRun(run))
  assert.doesNotMatch(body,/Test Person|someone@|secretvalue|supersecret|9876543210/)
  assert.match(body,/"inputTokens":34/)
})

test('real booking execution produces a timed step and expired history is excluded',async t=>{
  const store=await openStore(':memory:')
  t.after(()=>store.close())
  const run=begin('booking-assistant','sandbox',{leadName:'Test Person',bookingMode:'manual',requestedSlot:'Tomorrow'})
  await start(run,store)
  const detail=store.detail(run.id)
  assert.equal(detail.status,'passed')
  assert.equal(detail.steps.length,1)
  assert.equal(detail.steps[0].input.leadName,'[masked]')
  assert.equal(detail.steps[0].output.output.action,'create_pending_request')
  assert.ok(detail.steps[0].ms>=0)
  run.time-=8*86400000
  store.save(run)
  assert.equal(store.detail(run.id),null)
  assert.equal(store.list('sandbox','',0).length,0)
})

test('parallel application requests capture operational metadata only and never log debugger calls',async t=>{
  const store=await openStore(':memory:')
  t.after(()=>store.close())
  const action=observed('booking-assistant',async()=>({output:'private',inputTokens:12}))
  const app=monitor(store,'test-pass',async()=>{
    assert.ok(active.getStore())
    await action({model:'local',workspaceId:'customer',dnaApproved:true})
    return new Response('private')
  })
  await Promise.all(['leads','calendar'].map(route=>app(new Request('http://localhost/api/v1/'+route+'/customer?name=private'))))
  await app(new Request(base+'overview',{headers}))
  await new Promise(resolve=>setImmediate(resolve))
  const rows=store.list('application','',0)
  assert.equal(rows.length,2)
  for (const row of rows) {
    const detail=store.detail(String(row.id))
    assert.equal(detail.steps.length,1)
    assert.doesNotMatch(JSON.stringify(detail),/private|customer/)
  }
})
