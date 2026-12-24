import {NextRequest,NextResponse} from 'next/server'
import {z} from 'zod'
import {getUserFromRequest} from '@/lib/auth-unified'
import {bindUsOwner,usBindingState,usAccountScope} from '@/lib/sync/us-owner'

const input=z.object({id:z.string().min(1).max(128),version:z.string().datetime(),confirm:z.literal(true),action:z.literal('registerScope').optional()}).strict()
function reply(status:number,message:string){
  return NextResponse.json({message},{status,headers:{'Cache-Control':'private, no-store'}})
}
export async function POST(req:NextRequest){
  if(process.env.NODE_ENV!=='development')return reply(404,'仅供本机开发验收')
  const host=req.headers.get('host')
  if(!host||!['localhost:3001','127.0.0.1:3001'].includes(host)||req.headers.get('origin')!=='http://'+host||
    req.headers.get('content-type')?.split(';')[0]!=='application/json')return reply(403,'请从本机 3001 站点管理页操作')
  const user=await getUserFromRequest(req)
  if(!user?.id)return reply(401,'请重新登录')
  const parsed=input.safeParse(await req.json().catch(()=>null))
  if(!parsed.success)return reply(400,'请刷新账户后重试')
  try{
    if(parsed.data.action==='registerScope'){
      if(process.env.ADS_SCOPE_REGISTER_DEV!=='1')return reply(404,'未开启账户范围登记')
      const state=await usAccountScope(user.id,parsed.data.id,parsed.data.version,true)
      if(state==='created'||state==='present')return reply(200,'账户范围已登记，未分配角色')
      return reply(409,'账户版本或权限目录冲突，请刷新核对')
    }
    const result=await bindUsOwner(user.id,parsed.data)
    return reply(200,result.changed?'美国站店铺绑定完成，站点配置已加密':'美国站绑定已核验')
  }catch(e){
    if(e instanceof Error&&e.message==='无维护权限')return reply(403,'需要有效的超级管理员身份')
    return reply(409,'未确认绑定，请刷新并核对同步状态、店铺归属及双端授权')
  }
}

export async function GET(req:NextRequest){
  if(process.env.NODE_ENV!=='development')return reply(404,'仅供本机开发验收')
  if(!['localhost:3001','127.0.0.1:3001'].includes(req.headers.get('host')??''))return reply(403,'仅限本机')
  const user=await getUserFromRequest(req)
  if(!user?.id)return reply(401,'请重新登录')
  const ids=req.nextUrl.searchParams.getAll('id')
  if(ids.length!==1||!ids[0]||ids[0].length>128)return reply(400,'请选择账户')
  try{
    const state=await usBindingState(user.id,ids[0])
    const version=req.nextUrl.searchParams.get('version')
    if(state==='verified'&&version){
      const scope=await usAccountScope(user.id,ids[0],version)
      return NextResponse.json({message:'店铺已绑定，配置加密及审计已核对',scope,
        canRegister:scope==='missing'&&process.env.ADS_SCOPE_REGISTER_DEV==='1'},
        {headers:{'Cache-Control':'private, no-store'}})
    }
    return reply(200,state==='verified'?'店铺已绑定，配置加密及审计已核对':state==='unbound'?'尚未绑定店铺':'绑定或配置有变化，请重新核验')
  }catch(e){
    return e instanceof Error&&e.message==='无维护权限'?reply(403,'需要超级管理员核验'):reply(409,'暂无法核对绑定，请检查站点和同步状态')
  }
}
