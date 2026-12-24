import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {ExpandKeywordsTable, selectCandidatePage, freshRetryRows} from '@/components/ads/ExpandKeywordsTable'

let mockRows:unknown[]=[]
let mockTotal = 50
let mockFailed = false
jest.mock('@/hooks/use-ads', () => ({
  useAdsKeywords: () => ({data:{items:mockRows, pagination:{total:mockTotal}}}),
  useUpdateKeyword: () => ({isError:mockFailed}),
}))
jest.mock('@/components/ads/shared', () => ({useAdsPerms:()=>({hasPerm:()=>true}),fmtBid:()=>""}))
jest.mock('@/components/ui/toast', () => ({
  useToast:()=>({toasts:['fixture-error']}),
  ToastContainer:({toasts}:{toasts:string[]})=>toasts.join(''),
}))

test('expand candidates expose the second page and display failed saves',()=>{
  const render=()=>renderToStaticMarkup(createElement(ExpandKeywordsTable,{recommendationId:'fixture'}))
  expect(render()).not.toContain('下一页')
  mockTotal=51
  mockFailed=true
  const html=render()
  expect(html).toContain('下一页')
  expect(html).toContain('勾选保存失败')
  expect(html).toContain('fixture-error')
})

test('page actions skip unchanged selections and report partial failures',async()=>{
  const updatedAt=new Date(0).toISOString()
  const rows=[{id:'a',isSelected:true,updatedAt},{id:'b',isSelected:false,updatedAt},{id:'c',isSelected:false,updatedAt}]
  const save=jest.fn().mockRejectedValueOnce(Error('fixture')).mockResolvedValue(undefined)
  expect(await selectCandidatePage(rows,true,save)).toEqual({saved:1,failed:1,failedIds:['b']})
  expect(save.mock.calls.map(([edit])=>edit.id)).toEqual(['b','c'])
  save.mockClear()
  expect(await selectCandidatePage(rows,false,save)).toEqual({saved:1,failed:0,failedIds:[]})
  expect(save).toHaveBeenCalledWith({id:'a',data:{isSelected:false,expectedUpdatedAt:updatedAt}})
})

test('retry requires fresh rows and ignores already persisted changes',async()=>{
  const data={items:[{id:'a',isSelected:true},{id:'b',isSelected:false}]} as any
  expect(await freshRetryRows([data.items[0]],async()=>({isError:true,data}))).toBeNull()
  expect(await freshRetryRows([data.items[0],{id:'missing'} as any],async()=>({isError:false,data}))).toBeNull()
  for(const change of [{actionBid:0.5},{accountVersion:'changed'},{adAccountId:'other'},{externalId:'replacement'}]){
    expect(await freshRetryRows([{...data.items[0],...change}],async()=>({isError:false,data}))).toBeNull()
  }
  const rows=await freshRetryRows([data.items[0]],async()=>({isError:false,data}))
  expect(rows).toEqual([data.items[0]])
  const save=jest.fn()
  await selectCandidatePage(rows!,true,save)
  expect(save).not.toHaveBeenCalled()
})

test('only previously selected rows show the reselection warning',()=>{
  mockRows=[true,false].map(isSelected=>({id:String(isSelected),isSelected,needsReselection:true,keywordText:'fixture'}))
  try {
    const html=renderToStaticMarkup(createElement(ExpandKeywordsTable,{recommendationId:'fixture'}))
    expect(html.match(/需重选/g)).toHaveLength(1)
  } finally {mockRows=[]}
})
