import {createHash} from 'node:crypto'
import type {NextRequest} from 'next/server'

// Server-only ERP identity. The knowledge service independently resolves company and grants.
export async function portalIdentity(req:NextRequest,authenticate:(req:NextRequest)=>Promise<{id:string}|null>){
  const token=req.cookies.get('auth-token')?.value
  const cookies=req.headers.get('cookie')?.split(';').map(v=>v.trim()).filter(v=>v.startsWith('auth-token='))
  if(!token||cookies?.length!==1||cookies[0]!=='auth-token='+token||req.headers.has('authorization')||req.signal.aborted)return null
  const actor=(await authenticate(req))?.id
  if(typeof actor!=='string'||!actor||actor.trim()!==actor||req.signal.aborted)return null
  return Object.freeze({actor,sessionRef:createHash('sha256').update('erp-portal-v1:'+token).digest('hex')})
}

export function bindPortalSession(identity:NonNullable<Awaited<ReturnType<typeof portalIdentity>>>,
  current:()=>ReturnType<typeof portalIdentity>,allowed:(actor:string)=>Promise<boolean>){
  return async()=>{
    try{
      if(!await allowed(identity.actor))return null
      const live=await current()
      return live?.actor===identity.actor&&live.sessionRef===identity.sessionRef?identity.sessionRef:null
    }catch{return null}
  }
}
