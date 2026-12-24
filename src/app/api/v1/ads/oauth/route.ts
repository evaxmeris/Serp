import { randomBytes, createHash } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { getUserFromRequest } from '@/lib/auth-unified'
import { prisma } from '@/lib/prisma'
import { hasPermission } from '@/lib/permissions'
import { currentAdsAdmin } from '@/lib/ads/bid-market'
import { encrypt, decrypt } from '@/lib/crypto-utils'
import { POST as createAccount } from '../accounts/route'
import { PUT as updateAccount } from '../accounts/[id]/route'

// Direct advertiser flow for local development. No public callback or credential in the URL.
const redirect = 'https://www.amazon.com/'
const origins = new Set(['http://localhost:3001','http://127.0.0.1:3001'])
type Profile = { id: string; marketplaceId: string; country: string; name: string }
type Grant = { owner: string; state: string; client: string; secret: string; target: string;
  token?: string; profiles?: Profile[]; expires: number; busy?: boolean }
// Next dev may reload this route between consent and exchange. Keep the
// encrypted pending grants in the local worker across module reloads.
const worker = globalThis as typeof globalThis & { tradeErpAdsPending?: Map<string, Grant> }
const pending = worker.tradeErpAdsPending ??= new Map<string, Grant>()
const nonce = () => randomBytes(32).toString('hex')
const reply = (status:number, message:string, data:object={}) =>
  NextResponse.json({message,...data},{status,headers:{'Cache-Control':'no-store'}})

export async function POST(req:NextRequest) {
  const origin = req.headers.get('origin') || ''
  if (process.env.NODE_ENV !== 'development' || !origins.has(origin) ||
      req.headers.get('host') !== new URL(origin).host || !req.headers.get('content-type')?.startsWith('application/json'))
    return reply(403,'请在本机 3001 开发版授权')
  const user = await getUserFromRequest(req)
  const session = req.cookies.get('auth-token')?.value
  if (!user?.id || !session) return reply(401,'ERP 登录已失效，请重新登录本机 ERP')
  if (!await hasPermission(user.id,'ads:admin') || !await currentAdsAdmin(prisma,user.id))
    return reply(403,'当前 ERP 账户缺少广告管理权限（ads:admin）')
  if (!/^[a-f0-9]{64}$/i.test(process.env.ENCRYPTION_KEY || '')) return reply(503,'服务器加密配置不可用')
  const owner = createHash('sha256').update(JSON.stringify([user.id,session])).digest('hex')
  const body = await req.json().catch(()=>null)
  if (!body) return reply(400,'请求格式错误')
  if (body.action === 'start') {
    const {clientId,clientSecret,target=''} = body
    if (typeof clientId !== 'string' || !clientId.trim() || clientId.length>500 ||
        typeof clientSecret !== 'string' || !clientSecret.trim() || clientSecret.length>2000 ||
        typeof target !== 'string' || target.length>100) return reply(400,'请填写应用 ID 和密钥')
    if (pending.size>=100) return reply(429,'稍后再试')
    const state=nonce(), ticket=nonce(), ttl=600000, expires=Date.now()+ttl
    pending.set(ticket,{owner,state,client:encrypt(clientId.trim()),secret:encrypt(clientSecret.trim()),target,expires})
    setTimeout(()=>pending.delete(ticket),ttl).unref()
    const query=new URLSearchParams({client_id:clientId.trim(),scope:'advertising::campaign_management',
      response_type:'code',redirect_uri:redirect,state})
    return reply(200,'请前往亚马逊授权',{ticket,expires,url:'https://www.amazon.com/ap/oa?'+query})
  }
  const g=pending.get(body.ticket)
  if (!g) return reply(410,'ERP 未找到本次授权记录，可能已清理或开发服务已重启。请重新发起授权。')
  if (g.owner!==owner) return reply(410,'ERP 登录会话已更换，请在当前窗口重新发起授权。')
  if (g.expires<=Date.now()) {
    pending.delete(body.ticket)
    return reply(410,'ERP 的 10 分钟授权窗口已结束，请重新发起授权。')
  }
  if (g.busy) return reply(409,'正在处理，请稍候')
  g.busy=true
  try {
    if (body.action==='cancel') { pending.delete(body.ticket); return reply(200,'已取消') }
    const clientId=decrypt(g.client), clientSecret=decrypt(g.secret)
    if (body.action==='exchange' && !g.token && g.state) {
      if(typeof body.url!=='string'||body.url.length>8192||!URL.canParse(body.url)) return reply(400,'请粘贴完整返回网址')
      const url=new URL(body.url), params=url.searchParams
      if (url.origin==='https://www.amazon.com' && url.pathname==='/ap/oa')
        return reply(400,'这是授权起始页，尚未返回授权码。请展开 Amazon 的 Show Details；若提示 unknown scope，请核对应用的 Campaign Management 权限。')
      if (url.origin+url.pathname!==redirect || params.get('state')!==g.state ||
          params.getAll('state').length!==1 || params.getAll('code').length!==1 || !params.get('code'))
        return reply(400,'返回网址与本次授权不匹配，请检查是否已同意授权')
      g.state=''
      const options={redirect:'error',cache:'no-store',signal:AbortSignal.timeout(20000)} as const
      const token=await fetch('https://api.amazon.com/auth/o2/token',{...options,method:'POST',
        body:new URLSearchParams({grant_type:'authorization_code',code:params.get('code')!,redirect_uri:redirect,
          client_id:clientId,client_secret:clientSecret})})
      if(!token.ok) return reply(502,'授权码失效或应用信息错误，请重新授权')
      const t=await token.json()
      if(typeof t.refresh_token!=='string'||!t.refresh_token||typeof t.access_token!=='string'||!t.access_token)
        return reply(502,'未取得完整令牌，请重新授权')
      const res=await fetch('https://advertising-api.amazon.com/v2/profiles',{...options,
        headers:{Authorization:'Bearer '+t.access_token,'Amazon-Advertising-API-ClientId':clientId}})
      if(!res.ok) return reply(502,'读取北美广告账户失败，请检查广告权限后重新授权')
      const rows=JSON.parse((await res.text()).replace(/("profileId"\s*:\s*)(\d+)/g,'$1"$2"'))
      const markets=await prisma.adMarketplace.findMany({where:{isActive:true,code:{in:['US','CA','BR','MX']}},
        select:{code:true,marketplaceId:true}})
      const profiles:Profile[]=[]
      for(const row of rows) {
        const market=markets.find(m=>m.code===row.countryCode && m.marketplaceId===row.accountInfo?.marketplaceStringId)
        if(market && typeof row.profileId==='string' && /^\d{1,24}$/.test(row.profileId))
          profiles.push({id:row.profileId,marketplaceId:market.marketplaceId,country:market.code,name:String(row.accountInfo.name||'')})
      }
      if(!profiles.length) return reply(422,'未找到与 ERP 已启用站点匹配的北美广告账户')
      g.profiles=profiles
      g.token=encrypt(t.refresh_token)
      return reply(200,'请选择账户并确认保存',{profiles})
    }
    if(body.action!=='save'||!g.token) return reply(400,'请重新发起授权')
    const profile=g.profiles?.find(p=>p.id===body.profileId)
    if(!profile || typeof body.name!=='string'||!body.name.trim()) return reply(400,'请填写名称并选择已授权的站点')
    const {marketplaceId, id:externalId}=profile
    if(!await prisma.adMarketplace.findFirst({where:{marketplaceId,isActive:true,code:profile.country}}))
      return reply(409,'站点已停用')
    const existing=await prisma.adAccount.findFirst({
      where:{platformCode:'amazon',marketplaceId,deletedAt:null},
      select:{id:true,name:true,isActive:true,externalId:true,updatedAt:true}
    })
    if(g.target && existing?.id!==g.target)
      return reply(409,'原账户与所选站点不符，请检查站点')
    if(existing && (!existing.isActive || (existing.externalId && existing.externalId!==externalId)))
      return reply(409,'此站点账户已停用或绑定了其他 Profile，不能覆盖')
    const version=existing?.updatedAt.toISOString()
    if (!g.target && existing && (body.bindId!==existing.id || body.version!==version))
      return reply(409,'该站点已有账户，请确认是否更新其授权。',{
        binding:{id:existing.id,name:existing.name,version,profileId:externalId}
      })
    if(body.bindId && !existing) return reply(409,'账户已变化，请重新核对')
    const target=existing?.id
    const name=existing && !g.target ? existing.name : body.name.trim()
    // Reuse the permission checks, encryption, transactional audit and validation of the account routes.
    const headers=new Headers({'content-type':'application/json',cookie:req.headers.get('cookie')||''})
    const request=new NextRequest(req.url,{method:target?'PUT':'POST',headers,body:JSON.stringify({
      clientId,clientSecret,refreshToken:decrypt(g.token),externalId,marketplaceId,name,expectedUpdatedAt:version})})
    const saved=target?await updateAccount(request,{params:Promise.resolve({id:target})}):await createAccount(request)
    if(saved.status===409) return reply(409,'此站点已有账户或记录已变化，请重新检查后再保存')
    if(!saved.ok) return reply(saved.status,'保存失败，请检查账户名称、权限和站点配置')
    pending.delete(body.ticket)
    return reply(200,'广告授权已保存')
  } catch { return reply(502,'授权处理异常，请检查网络后重试') }
  finally { g.busy=false }
}
