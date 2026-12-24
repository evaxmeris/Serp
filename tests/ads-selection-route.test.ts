import {NextRequest} from 'next/server'
import {GET,POST} from '@/app/api/v1/ads/api/route'
import {prisma} from '@/lib/prisma'
import {hasPermission} from '@/lib/permissions'

jest.mock('@/lib/prisma',()=>({prisma:{$transaction:jest.fn(),adAccount:{findFirst:jest.fn()}}}))
jest.mock('@/lib/auth-unified',()=>({getUserFromRequest:async()=>({id:'operator'})}))
jest.mock('@/lib/permissions',()=>({hasPermission:jest.fn()}))
jest.mock('@/lib/ads/api-fetcher',()=>({getApiFetcherStatus:jest.fn()}))

const tx={userRole:{findFirst:jest.fn()},adRecommendation:{findFirst:jest.fn()},adKeyword:{findMany:jest.fn()},auditLog:{create:jest.fn()}}
const run=(confirm=false)=>POST(new NextRequest('http://localhost/api/v1/ads/api',{
  method:'POST',body:JSON.stringify({accountId:'a',recommendationId:'batch',confirm})
}))
beforeEach(()=>{
  jest.resetAllMocks()
  jest.mocked(hasPermission).mockResolvedValue(true)
  ;(prisma.$transaction as jest.Mock).mockImplementation(fn=>fn(tx))
  tx.userRole.findFirst.mockResolvedValue({id:'assignment'})
  tx.adRecommendation.findFirst.mockResolvedValue({id:'batch',adAccount:{updatedAt:new Date(1)}})
  tx.adKeyword.findMany.mockResolvedValue([{adAccountId:'a',updatedAt:new Date(2),action:'KEEP'}])
})
test('live or unauthorized requests stop before database access',async()=>{
  expect((await run(true)).status).toBe(403)
  jest.mocked(hasPermission).mockResolvedValue(false)
  expect((await run()).status).toBe(403)
  expect(prisma.$transaction).not.toHaveBeenCalled()
})
test('account, report and selected rows must agree',async()=>{
  tx.adRecommendation.findFirst.mockResolvedValueOnce(null)
  expect((await run()).status).toBe(403)
  expect(tx.adRecommendation.findFirst.mock.calls[0][0].where).toMatchObject({
    id:'batch',adAccountId:'a',report:{adAccountId:'a'},adAccount:{isActive:true,deletedAt:null}
  })
  expect(tx.adKeyword.findMany).not.toHaveBeenCalled()
  tx.adKeyword.findMany.mockResolvedValueOnce([{adAccountId:'other'}])
  expect((await run()).status).toBe(403)
  expect(tx.auditLog.create).not.toHaveBeenCalled()
})
test('preview requires audit and never reports execution',async()=>{
  tx.auditLog.create.mockRejectedValueOnce(new Error('fixture'))
  expect((await run()).status).toBe(500)
  expect((await (await run()).json()).data).toMatchObject({total:1,executable:false,dryRun:true})
  expect(tx.auditLog.create.mock.calls[1][0].data).toMatchObject({
    userId:'operator',entityId:'batch',entityType:'AdRecommendation',details:{total:1}
  })
})

test('cached edit permission does not survive assignment withdrawal',async()=>{
  tx.userRole.findFirst.mockResolvedValue(null)
  expect((await run()).status).toBe(403)
  expect(tx.adRecommendation.findFirst).not.toHaveBeenCalled()
})

test('status checks metadata without loading credential values or exposing profile',async()=>{
  const query=prisma.adAccount.findFirst as jest.Mock
  const read=()=>GET(new NextRequest('http://localhost/api/v1/ads/api?accountId=a'))
  query.mockResolvedValue({externalId:'123456',marketplace:{code:'US'}})
  const response=await read()
  expect(response.headers.get('Cache-Control')).toContain('no-store')
  const body=await response.json()
  expect(body.data).toMatchObject({configured:true,mode:'local',onlineVerified:false})
  expect(JSON.stringify(body)).not.toContain('123456')
  expect(query.mock.calls[0][0].select).toEqual({externalId:true,marketplace:{select:{code:true}}})
  query.mockResolvedValue({externalId:'bad',marketplace:{code:'US'}})
  expect((await (await read()).json()).data.configured).toBe(false)
})

test('preview reports export-order line numbers without returning keyword content',async()=>{
  tx.adKeyword.findMany.mockResolvedValue([{adAccountId:'a',action:'NEGATE',amazonCampaignId:'c',keywordText:'example'},
    {adAccountId:'a',action:'RAISE_BID',keywordText:'private fixture'}])
  const {data}=await (await run()).json()
  expect(tx.adKeyword.findMany.mock.calls[0][0].orderBy).toEqual([{source:'asc'},{rawRowIndex:'asc'},{createdAt:'asc'},{id:'asc'}])
  expect(data.issues).toEqual([{line:2,reason:'缺少有效目标、匹配方式或出价'}])
  expect(JSON.stringify(data)).not.toContain('private fixture')
})
