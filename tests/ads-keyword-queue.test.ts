import {QueryClient,QueryObserver,MutationObserver} from '@tanstack/react-query'
import {keywordEditOptions} from '@/hooks/use-ads'

test('queued edits survive an earlier failure and refresh after the last write', async()=>{
  const client=new QueryClient()
  const key=['ads-keywords','fixture']
  const load=jest.fn(async()=>({items:[{id:'k',isSelected:false}]}))
  await client.fetchQuery({queryKey:key,queryFn:load})
  const unsubscribe=new QueryObserver(client,{queryKey:key,queryFn:load,staleTime:Infinity}).subscribe(()=>{})
  const calls:boolean[]=[]
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const options=keywordEditOptions(client)
  options.mutationFn=async ({data})=>{
    calls.push(!!data.isSelected)
    if(calls.length===1){await gate;throw Error('fixture')}
  }
  const edit=(value:boolean)=>new MutationObserver(client,options).mutate({id:'k',data:{isSelected:value}})
  const first=edit(true).catch(()=>null)
  const second=edit(false)
  await new Promise(resolve=>setTimeout(resolve,0))
  expect(calls).toEqual([true])
  expect(client.isMutating()).toBe(2)
  release()
  await Promise.all([first,second])
  expect(calls).toEqual([true,false])
  expect(load).toHaveBeenCalledTimes(2)
  expect(client.isMutating()).toBe(0)
  unsubscribe()
  client.clear()
})
