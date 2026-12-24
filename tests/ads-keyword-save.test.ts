import {NextRequest} from 'next/server'
import {PUT} from '@/app/api/v1/ads/keywords/[id]/route'
import {prisma} from '@/lib/prisma'


jest.mock('@/lib/prisma',()=>({prisma:{$transaction:jest.fn(),userRole:{findFirst:jest.fn()},adKeyword:{findFirst:jest.fn(),update:jest.fn()}}}))
jest.mock('@/lib/auth-unified',()=>({getUserFromRequest:async()=>({id:'operator'})}))
jest.mock('@/lib/permissions',()=>({hasPermission:async()=>true}))
const audit=jest.fn()
const role=prisma.userRole.findFirst as jest.Mock
const update=prisma.adKeyword.update as jest.Mock
const row={id:'k',adAccount:{updatedAt:new Date(100)},updatedAt:new Date(0),adAccountId:'account',recommendationId:'batch',isSelected:false}
const run=(expectedUpdatedAt?:string)=>PUT(new NextRequest('http://localhost/api/v1/ads/keywords/k',{
  method:'PUT', headers:{'content-type':'application/json'},body:JSON.stringify({isSelected:true,expectedUpdatedAt})
}),{params:{id:'k'}})
beforeEach(()=>{
  jest.resetAllMocks()
  ;(prisma.$transaction as jest.Mock).mockImplementation(fn=>fn({
    userRole:prisma.userRole,adKeyword:prisma.adKeyword,auditLog:{create:audit}
  }))
  role.mockResolvedValue({id:'editor'})
  ;(prisma.adKeyword.findFirst as jest.Mock).mockResolvedValue(row)
  update.mockResolvedValue({...row,isSelected:true})
})
test('editor revoked during lookup cannot save',async()=>{
  role.mockResolvedValueOnce({id:'editor'}).mockResolvedValueOnce(null)
  expect((await run()).status).toBe(403)
  expect(update).not.toHaveBeenCalled()
  expect(audit).not.toHaveBeenCalled()
})
test('stale row blocks the edit and a fresh retry succeeds',async()=>{
  update.mockRejectedValueOnce({code:'P2025'})
  expect((await run()).status).toBe(409)
  expect(audit).not.toHaveBeenCalled()
  expect((await run()).status).toBe(200)
  expect(audit).toHaveBeenCalledTimes(1)
  expect(update.mock.calls[1][0].where).toMatchObject({
    updatedAt:row.updatedAt,adAccount:{updatedAt:row.adAccount.updatedAt,platformCode:'amazon',isActive:true,deletedAt:null,marketplace:{isActive:true}},
    recommendation:{adAccountId:'account',report:{adAccountId:'account'}}
  })
})

test('audit failure rejects the edit transaction before commit',async()=>{
  const commit=jest.fn()
  const txUpdate=jest.fn().mockResolvedValue({...row,isSelected:true})
  ;(prisma.$transaction as jest.Mock).mockImplementationOnce(async fn=>{
    const result=await fn({userRole:prisma.userRole,adKeyword:{update:txUpdate},auditLog:{create:audit}})
    commit()
    return result
  })
  audit.mockRejectedValueOnce(new Error('fixture'))
  const log=jest.spyOn(console,'error').mockImplementation(()=>{})
  try {
    expect((await run()).status).toBe(500)
    expect(update).not.toHaveBeenCalled()
    expect(txUpdate).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledTimes(1)
    expect(commit).not.toHaveBeenCalled()
  } finally { log.mockRestore() }
})

test('old page versions cannot overwrite a later edit',async()=>{
  expect((await run(new Date(1000).toISOString())).status).toBe(409)
  expect(update).not.toHaveBeenCalled()
  expect(audit).not.toHaveBeenCalled()
  expect((await run(row.updatedAt.toISOString())).status).toBe(200)
})

test('editing a bid cannot silently renew a selection from an earlier account version',async()=>{
  ;(prisma.adKeyword.findFirst as jest.Mock).mockResolvedValue({...row,isSelected:true})
  const result=await PUT(new NextRequest('http://localhost/api/v1/ads/keywords/k',{
    method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({actionBid:0.45})
  }),{params:{id:'k'}})
  expect(result.status).toBe(409)
  expect(update).not.toHaveBeenCalled()
  expect(audit).not.toHaveBeenCalled()
  expect((await run()).status).toBe(200)
})
