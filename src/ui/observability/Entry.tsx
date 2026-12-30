import { useRef, useState } from 'react'
import { Activity, LockKeyhole, X } from 'lucide-react'
import './observability.css'

export async function debugApi<T>(path:string,body?:unknown):Promise<T> {
  const res=await fetch('/api/v1/observability/'+path,{
    method:body?'POST':'GET',headers:{'Content-Type':'application/json','X-Buildicy-Debug':'1'},
    body:body ? JSON.stringify(body) : undefined,cache:'no-store'
  })
  if(res.status===401 && path!=='login') window.location.replace('/login')
  const data=await res.json().catch(()=>null)
  if(!res.ok) throw new Error(typeof data?.error==='string'?data.error:'Debugger unavailable. Check local API configuration.')
  return data
}

export function DebuggerEntry(){
  const dialog=useRef<HTMLDialogElement>(null)
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  return <div className="obs-entry">
    <button type="button" onClick={()=>{setError('');dialog.current?.showModal()}}><Activity size={16}/>Observability Debugger</button>
    <dialog ref={dialog} onClose={()=>dialog.current?.querySelector('form')?.reset()}>
      <form onSubmit={async e=>{
        e.preventDefault()
        setBusy(true)
        try {
          await debugApi('login',{password:new FormData(e.currentTarget).get('password')})
          window.location.assign('/observability')
        } catch(err){setError((err as Error).message)} finally {setBusy(false)}
      }}>
        <button type="button" aria-label="Close" onClick={()=>dialog.current?.close()}><X size={18}/></button>
        <LockKeyhole color="#235dcc"/>
        <h2>Observability Debugger</h2>
        <label>Debugger password<input required autoFocus name="password" type="password" autoComplete="off"/></label>
        {error && <p role="alert">{error}</p>}
        <button disabled={busy}>{busy?'Checking…':'Unlock debugger'}</button>
      </form>
    </dialog>
  </div>
}
