import {NextRequest,NextResponse} from 'next/server'
import {z} from 'zod'
import {prisma} from '@/lib/prisma'
import {getUserFromRequest} from '@/lib/auth-unified'
import {dayInbox,dayWorkbench} from '@/lib/ads/day-workbench'

const digest=z.string().regex(/^[a-f0-9]{64}$/)
const scope=z.object({account:z.string().min(1).max(100),version:z.string().datetime(),day:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),base:digest,digest})
const schema=z.discriminatedUnion('action',[
  z.object({action:z.literal('inbox'),page:z.number().int().min(1).max(500)}).strict(),
  scope.extend({action:z.literal('list')}).strict(),
  scope.extend({action:z.literal('add'),terms:z.array(z.string().min(1).max(512)).min(1).max(100)}).strict(),
  scope.extend({action:z.literal('batchReview'),items:z.array(z.object({id:digest,
    revision:z.number().int().positive().max(2147483646)}).strict()).min(1).max(100),
    outcome:z.enum(['观察','已核对','需复查'])}).strict(),
  scope.extend({action:z.literal('review'),id:digest,revision:z.number().int().positive().max(2147483646),
    outcome:z.enum(['观察','已核对','需复查'])}).strict()
])
export async function POST(req:NextRequest){
  const reply=(status:number,data:object={})=>NextResponse.json(data,{status,headers:{'Cache-Control':'private, no-store'}})
  if(process.env.NODE_ENV==='production'||process.env.ADS_DAY_TASKS_DEV!=='1')return reply(404)
  const host=req.headers.get('host')
  if(!host||!['localhost:3001','127.0.0.1:3001'].includes(host)||req.headers.get('origin')!=='http://'+host||
    req.headers.get('content-type')?.split(';')[0]!=='application/json')return reply(403)
  const user=await getUserFromRequest(req)
  if(!user?.id)return reply(401)
  const command=schema.safeParse(await req.json().catch(()=>null))
  if(!command.success)return reply(400)
  try{
    const body=command.data
    if(body.action==='inbox')return reply(200,await prisma.$transaction(tx=>dayInbox(tx,user.id,body.page),{isolationLevel:'Serializable'}))
    const tasks=await prisma.$transaction(tx=>dayWorkbench(tx,user.id,body),{isolationLevel:'Serializable'})
    return reply(200,{tasks})
  }catch{return reply(409)}
}
