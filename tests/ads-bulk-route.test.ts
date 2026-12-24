import {NextRequest} from 'next/server'
import ExcelJS from 'exceljs'
import {POST} from '@/app/api/v1/ads/bulk-table/route'
import {prisma} from '@/lib/prisma'
import {readBulkResponse} from '@/lib/ads/bulk-download'
import {BULK_HEADERS} from '@/lib/ads/bulk-table'

jest.mock('@/lib/prisma',()=>({prisma:{$transaction:jest.fn(),userRole:{findFirst:jest.fn()},adRecommendation:{findFirst:jest.fn()},auditLog:{create:jest.fn()}}}))
jest.mock('@/lib/auth-unified',()=>({getUserFromRequest:async()=>({id:'operator'})}))
jest.mock('@/lib/permissions',()=>({hasPermission:async()=>true}))
const query=prisma.adRecommendation.findFirst as jest.Mock
const audit=prisma.auditLog.create as jest.Mock
const run=(confirmEmpty=false)=>POST(new NextRequest('http://localhost/api/v1/ads/bulk-table',{
  method:'POST',body:JSON.stringify({accountId:'a',recommendationId:'sample',confirmEmpty})
}))
const row={updatedAt:new Date(200),adAccountId:'a',externalId:'k',amazonCampaignId:'c',adGroupId:'g',matchType:'EXACT',
  state:'ENABLED',keywordText:'example',action:'RAISE_BID',bid:0.4,actionBid:0.43,overrideBid:0.44}
const role=prisma.userRole.findFirst as jest.Mock
beforeEach(()=>{
  jest.resetAllMocks()
  role.mockResolvedValue({id:'assignment'})
  ;(prisma.$transaction as jest.Mock).mockImplementation(fn=>fn(prisma))
})
test('route returns a downloadable workbook with audited manual bid',async()=>{
  query.mockResolvedValue({adAccount:{updatedAt:new Date(100)},keywords:[row]})
  const {file,stats}=await readBulkResponse(await run())
  expect(stats.bidChange).toBe(1)
  expect(query.mock.calls[0][0].where).toMatchObject({id:'sample',adAccountId:'a',report:{adAccountId:'a'}})
  expect(audit.mock.calls[0][0].data.details).toMatchObject({accountId:'a',bidChange:1})
  const workbook=new ExcelJS.Workbook()
  await workbook.xlsx.load(await file.arrayBuffer())
  expect(workbook.worksheets[0].getRow(2).getCell(BULK_HEADERS.indexOf('Bid')+1).value).toBe(0.44)
})
test('reject stale selection, mixed accounts, duplicate targets and failed audit',async()=>{
  query.mockResolvedValueOnce(null).mockResolvedValueOnce({adAccount:{updatedAt:new Date(100)},keywords:[{...row,adAccountId:'b'}]})
    .mockResolvedValueOnce({adAccount:{updatedAt:new Date(100)},keywords:[row,row]}).mockResolvedValue({adAccount:{updatedAt:new Date(100)},keywords:[row]})
  for(const status of [403,403,400]) expect((await run()).status).toBe(status)
  expect(audit).not.toHaveBeenCalled()
  audit.mockRejectedValueOnce(new Error('fixture'))
  expect((await run()).status).toBe(500)
})
test('empty workbook needs confirmation and malformed downloads are rejected',async()=>{
  query.mockResolvedValue({adAccount:{updatedAt:new Date(100)},keywords:[]})
  expect((await (await run()).json()).code).toBe('EMPTY_LIST')
  const empty=await readBulkResponse(await run(true))
  expect(empty.stats.bidChange).toBe(0)
  await expect(readBulkResponse(new Response('login'))).rejects.toThrow()
})

test('withdrawal during workbook generation prevents download',async()=>{
  query.mockResolvedValue({adAccount:{updatedAt:new Date(100)},keywords:[row]})
  role.mockResolvedValueOnce({id:'assignment'}).mockResolvedValueOnce(null)
  expect((await run()).status).toBe(403)
  expect(audit).not.toHaveBeenCalled()
})

test('changed selection, edited bid or removed account invalidates workbook before audit',async()=>{
  for(const latest of [{adAccount:{updatedAt:new Date(100)},keywords:[]},{adAccount:{updatedAt:new Date(100)},keywords:[{...row,overrideBid:0.45}]},null]){
    query.mockResolvedValueOnce({adAccount:{updatedAt:new Date(100)},keywords:[row]}).mockResolvedValueOnce(latest)
    const response=await run()
    expect(response.status).toBe(latest?409:403)
    expect(response.headers.get('Content-Disposition')).toBeNull()
  }
  expect(audit).not.toHaveBeenCalled()
})

test('export uses stable report order on both selection reads',async()=>{
  query.mockResolvedValue({adAccount:{updatedAt:new Date(100)},keywords:[row]})
  expect((await run()).status).toBe(200)
  expect(query).toHaveBeenCalledTimes(2)
  for(const [args] of query.mock.calls){
    expect(args.select.keywords.orderBy).toEqual([{source:'asc'},{rawRowIndex:'asc'},{createdAt:'asc'},{id:'asc'}])
  }
})
