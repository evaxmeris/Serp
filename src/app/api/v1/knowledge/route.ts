import {portalIdentity,bindPortalSession} from '@/lib/knowledge-portal-session'
import {request as localRequest} from 'node:http'
import {homedir} from 'node:os'
import {NextRequest,NextResponse} from 'next/server'
import {queueResponse} from '@/lib/knowledge-queue'
import {z} from 'zod'
import {getUserFromRequest} from '@/lib/auth-unified'
import {prisma} from '@/lib/prisma'

const excerpt=z.object({
  card_id:z.string().regex(/^[a-f0-9]{64}$/),version:z.number().int().positive().safe(),
  text:z.string().min(1).max(30000),expiresAt:z.number().int().positive().safe()
}).strict()
const preflight=z.object({
  target:z.enum(['verified','disputed']),
  cards:z.array(excerpt.pick({card_id:true,version:true}).extend({index:z.number().int().min(0).max(24)}).strict()).min(1).max(25)
    .refine(cards=>new Set(cards.map(c=>c.card_id)).size===cards.length&&cards.every((c,i)=>i===0||cards[i-1].index<c.index))
}).strict()
const schema=z.discriminatedUnion('action',[
  preflight.extend({action:z.literal('reviewPreflight'),cursor:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict(),
  excerpt.pick({card_id:true,version:true}).extend({action:z.literal('reviewExcerpt'),
    index:z.number().int().min(0).max(24),cursor:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict(),
  z.object({action:z.literal('status')}).strict(),
  z.object({action:z.literal('queue'),cursor:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict(),
  z.object({action:z.literal('search'),query:z.string().trim().min(1).max(120)}).strict(),
  z.object({action:z.literal('resolve'),id:z.string().min(1).max(160),citation:z.string().regex(/^[0-9a-f]{64}$/)}).strict()
])
function read(payload:object){
  return new Promise<unknown>((resolve,reject)=>{
    const req=localRequest({socketPath:homedir()+'/.local/run/eb-portal/read.sock',path:'/read',method:'POST',
      headers:{'Content-Type':'application/json'}},res=>{
      let body=''
      res.setEncoding('utf8')
      res.on('error',reject)
      res.on('data',chunk=>{body+=chunk;if(body.length>2000000)res.destroy(Error())})
      res.on('end',()=>{
        if(res.statusCode!==200)return reject(Error())
        try{resolve(JSON.parse(body))}catch{reject(Error())}
      })
    })
    req.on('error',reject)
    req.setTimeout(5000,()=>req.destroy(Error()))
    req.end(JSON.stringify(payload))
  })
}
const reply=(status:number,data:unknown)=>NextResponse.json(data,{status,headers:{'Cache-Control':'private, no-store'}})
export async function POST(req:NextRequest){
  const current=()=>portalIdentity(req,getUserFromRequest)
  const identity=await current()
  if(!identity)return reply(401,{})
  const input=schema.safeParse(await req.json().catch(()=>null))
  if(!input.success)return reply(400,{})
  const allowed=async(userId:string)=>!!await prisma.userRole.findFirst({where:{userId,user:{isActive:true,isApproved:true,disabledAt:null},
    role:{isActive:true,OR:[{name:'super-admin'},{permissions:{some:{permission:{code:'dashboard:view',isActive:true}}}}]}},select:{id:true}})
  try{
    const active=bindPortalSession(identity,current,allowed)
    if(!await active())return reply(403,{})
    if(input.data.action==='reviewPreflight'){
      if(req.headers.get('origin')!==req.nextUrl.origin||req.headers.get('content-type')?.split(';')[0]!=='application/json')return reply(403,{})
      const requested=input.data
      const response=preflight.extend({preflightOnly:z.literal(true)}).strict().safeParse(await read({...requested,...identity}))
      if(!response.success||response.data.target!==requested.target||
        JSON.stringify(response.data.cards)!==JSON.stringify(requested.cards)||!await active())return reply(403,{})
      return reply(200,{preflightOnly:true,target:requested.target,count:requested.cards.length})
    }
    if(input.data.action==='reviewExcerpt'){
      if(req.headers.get('origin')!==req.nextUrl.origin||req.headers.get('content-type')?.split(';')[0]!=='application/json')return reply(403,{})
      const requested=input.data
      const value=await read({...requested,...identity})
      const parsed=excerpt.safeParse(value)
      if(!parsed.success||!await active())return reply(403,{})
      const item=parsed.data
      const now=Date.now()
      if(item.card_id!==requested.card_id||item.version!==requested.version||!item.text.trim()||
        item.expiresAt<=now||item.expiresAt>now+30000)return reply(403,{})
      return reply(200,{...item,ttlMs:item.expiresAt-now})
    }
    const result=await read(input.data.action==='queue'?{action:'queue',previewHints:true,paginate:true,cursor:input.data.cursor,...identity}:input.data)
    if(!await active())return reply(403,{})
    if(input.data.action!=='queue')return reply(200,result)
    const queue=queueResponse.parse(result)
    if(!!input.data.cursor!==('offset' in queue&&!!queue.offset))return reply(200,{available:false})
    return reply(200,queue)
  }catch{return reply(503,{})}
}
