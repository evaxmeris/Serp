import {NextRequest,NextResponse} from 'next/server'
import {z} from 'zod'
import {getUserFromRequest} from '@/lib/auth-unified'
import {prisma} from '@/lib/prisma'
import {receiptCsv,readTermReceipts,saveTermReceipts} from '@/lib/ads/term-receipt'
import {decisions,receiptSorts} from '@/lib/ads/term-review'

const scope=z.object({group:z.number().int().positive().optional(),accountId:z.string().trim().min(1).max(100),reportId:z.string().regex(/^sp_[a-f0-9]{64}$/)})
const criteria=z.object({target:z.number().finite().positive(),minimum:z.number().int().positive().safe(),confirmed:z.literal(true)}).strict().optional()
const performance=z.object({mode:z.enum(['above','waste']).optional(),maxAcos:z.number().finite().nonnegative().optional(),minSpend:z.number().finite().nonnegative().optional(),
  minClicks:z.number().int().nonnegative().safe().optional(),zeroOrders:z.boolean().optional()}).strict()
  .refine(f=>f.mode==='above'?f.maxAcos!==undefined:f.mode!=='waste'||f.maxAcos===undefined)
const search=scope.extend({exact:z.boolean().optional(),performance:performance.optional(),sort:z.enum(receiptSorts).optional(),query:z.string().trim().max(512).optional(),decision:z.enum(decisions).optional(),
    outcome:z.enum(['保留观察','人工已处理','执行失败']).optional(),filter:z.enum(['all','pending','recorded','failed','resolved','different','unrated','crossGroup']).optional()})
const command=z.discriminatedUnion('action',[
  scope.extend({action:z.literal('VERIFY'),operation:z.enum(['RECORD','RESOLVE']),entries:z.array(z.object({
    row:z.number().int().nonnegative(),decision:z.enum(decisions),criteria,outcome:z.enum(['保留观察','人工已处理','执行失败'])
  }).strict()).min(1).max(100)}).strict(),
  search.extend({action:z.literal('READ'),page:z.number().int().min(1).max(100000)}).strict(),
  search.extend({action:z.literal('EXPORT'),version:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
  scope.extend({action:z.literal('RESOLVE'),confirm:z.literal(true),sourceVersion:z.string().regex(/^[a-f0-9]{64}$/),entries:z.array(z.object({
    row:z.number().int().nonnegative(),decision:z.enum(decisions),outcome:z.literal('人工已处理')
  }).strict()).min(1).max(100)}).strict(),
  scope.extend({action:z.literal('RECORD'),confirm:z.literal(true),sourceVersion:z.string().regex(/^[a-f0-9]{64}$/),entries:z.array(z.object({
    row:z.number().int().nonnegative(),decision:z.enum(decisions),criteria,outcome:z.enum(['保留观察','人工已处理','执行失败'])
  }).strict()).min(1).max(100)}).strict()
])
function reply(status:number,data:object={}){
  return NextResponse.json(data,{status,headers:{'Cache-Control':'private, no-store'}})
}
export async function POST(req:NextRequest){
  if(process.env.NODE_ENV==='production'||process.env.ADS_TERM_RECEIPTS_DEV!=='1')return reply(404)
  const host=req.headers.get('host')
  if(!host||!['localhost:3001','127.0.0.1:3001'].includes(host)||req.headers.get('origin')!=='http://'+host||
     req.headers.get('content-type')?.split(';')[0]!=='application/json')return reply(403)
  const user=await getUserFromRequest(req)
  if(!user?.id)return reply(401)
  const parsed=command.safeParse(await req.json().catch(()=>null))
  if(!parsed.success)return reply(400)
  const body=parsed.data
  if((body.action==='READ'||body.action==='EXPORT')&&(body.exact?!body.query:(body.query?.length??0)>120))return reply(400)
  try{
    if(body.action==='EXPORT'){
      const data=await readTermReceipts(prisma,user.id,body.accountId,body.reportId,1,body.group,body.filter,
        body.decision,body.outcome,body.query,body.version,body.sort,body.performance,body.exact)
      return new NextResponse(receiptCsv(data),{headers:{'Content-Type':'text/csv; charset=utf-8',
        'Cache-Control':'private, no-store','Content-Disposition':'attachment; filename="term-review.csv"'}})
    }
    if(body.action==='VERIFY'){
      const checked=await saveTermReceipts(prisma,user.id,body.accountId,body.reportId,body.entries,body.group,body.operation==='RESOLVE',true)
      return reply(200,{data:{verified:checked.total}})
    }
    const result=body.action==='READ'?await readTermReceipts(prisma,user.id,body.accountId,body.reportId,body.page,body.group,body.filter,body.decision,body.outcome,body.query,undefined,body.sort,body.performance,body.exact):
      await saveTermReceipts(prisma,user.id,body.accountId,body.reportId,body.entries,body.group,body.action==='RESOLVE',false,body.sourceVersion)
    return reply(200,{data:result})
  }catch(error){
    if(body.action==='READ'&&error instanceof Error&&['无复核权限','复核权限变化'].includes(error.message))
      return reply(403)
    if(error instanceof Error&&error.message==='同期报告版本已变化')return reply(412,{message:error.message})
    if(error instanceof Error&&error.message==='缺少可信归档')return reply(422,{message:'未找到同版本可信归档'})
    return reply(409,{message:'请复核权限、报告版本或已有回执。'})}
}
