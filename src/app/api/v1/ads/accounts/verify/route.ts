import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { getUserFromRequest } from '@/lib/auth-unified'
import { hasPermission } from '@/lib/permissions'
import { currentAdsAdmin, usMarketplaceId } from '@/lib/ads/bid-market'

const field = z.string().trim().min(1).max(8192)
const schema = z.object({
  marketplaceId: z.literal(usMarketplaceId), externalId: z.string().trim().regex(/^\d{1,24}$/),
  clientId: field, clientSecret: field, refreshToken: field,
})
const reply = (status: number, message: string) =>
  NextResponse.json({ success: status === 200, message }, { status, headers: { 'Cache-Control': 'no-store' } })

export async function POST(request: NextRequest) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') return reply(415, '需要 JSON')
  const user = await getUserFromRequest(request)
  if (!user || !await hasPermission(user.id, 'ads:admin') || !await currentAdsAdmin(prisma, user.id))
    return reply(403, '需要广告管理权限')
  const input = schema.safeParse(await request.json().catch(() => null))
  if (!input.success) return reply(400, '请选择美国站并完整输入四项广告凭据')
  const { marketplaceId, externalId, clientId, clientSecret, refreshToken } = input.data
  const market = await prisma.adMarketplace.findFirst({
    where: { marketplaceId, code: 'US', currency: 'USD', isActive: true }, select: { id: true },
  })
  if (!market) return reply(409, '美国站尚未启用')
  const options = { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15000) } as const
  try {
    const token = await fetch('https://api.amazon.com/auth/o2/token', {
      ...options, method: 'POST', body: new URLSearchParams({
        grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken,
      }),
    })
    if (!token.ok) return reply(502, '广告授权请求失败，请检查应用凭据及 Refresh Token')
    const { access_token } = await token.json()
    if (typeof access_token !== 'string' || !access_token) return reply(502, '未取得访问令牌')
    const profiles = await fetch('https://advertising-api.amazon.com/v2/profiles', {
      ...options, headers: { Authorization: 'Bearer ' + access_token, 'Amazon-Advertising-API-ClientId': clientId },
    })
    if (!profiles.ok) return reply(502, '无法读取广告 Profile，请检查授权或稍后重试')
    // Preserve numeric profile IDs beyond JavaScript's safe integer range.
    const rows = JSON.parse((await profiles.text()).replace(/("profileId"\s*:\s*)(\d+)/g, '$1"$2"'))
    if (!Array.isArray(rows) || !rows.some(p => p?.profileId === externalId && p.countryCode === 'US'
        && p.accountInfo?.marketplaceStringId === marketplaceId))
      return reply(422, '授权结果中没有匹配的美国站 Profile')
    return reply(200, '美国站广告 Profile 验证通过，尚未保存')
  } catch {
    return reply(502, '亚马逊连接超时或响应异常，请稍后重试')
  }
}
