'use client'

import {useEffect,useState,type ReactNode} from 'react'
import {useQueryClient} from '@tanstack/react-query'

export default function AdsLayout({children}:{children:ReactNode}){
  const client=useQueryClient()
  const [ended,setEnded]=useState(false)
  useEffect(()=>{
    function identity(value:string|null){
      try{
        const user=JSON.parse(value??'null')
        return user?.id??user?.email??null
      }catch{return null}
    }
    const original=identity(localStorage.getItem('user'))
    function end(){
      setEnded(true)
      client.clear()
    }
    function changed(event:StorageEvent){
      if(event.storageArea!==localStorage)return
      if(event.key===null||event.key==='user'&&(!event.newValue||identity(event.newValue)!==original))end()
    }
    function restore(event:PageTransitionEvent){
      if(event.persisted)end()
    }
    window.addEventListener('storage',changed)
    window.addEventListener('pageshow',restore)
    window.addEventListener('erp:logout',end)
    return ()=>{
      window.removeEventListener('storage',changed)
      window.removeEventListener('pageshow',restore)
      window.removeEventListener('erp:logout',end)
    }
  },[client])
  return <div className="erp-page min-w-0 pb-8">{ended?
    <p role="status">请重新核验登录状态。<button className="underline" onClick={()=>window.location.reload()}>重新载入广告页面</button></p>
    :children}</div>
}
