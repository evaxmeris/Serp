const assert = require('node:assert/strict')
const ts = require('typescript')
const fs = require('node:fs')
const {NextRequest} = require('next/server')
const file = 'src/app/api/v1/ads/accounts/verify/route.ts'
const js = ts.transpileModule(fs.readFileSync(file,'utf8'), {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
}).outputText
let admin = false, active = true, calls = 0
const id = 'ATVPDKIKX0DER'
const deps = {
  '@/lib/auth-unified': {getUserFromRequest: async () => ({id:'test'})},
  '@/lib/permissions': {hasPermission: async () => true},
  '@/lib/ads/bid-market': {currentAdsAdmin: async () => admin, usMarketplaceId:id},
  '@/lib/prisma': {prisma:{adMarketplace:{findFirst:async () => active}}},
}
const handlers = {}
const body = {marketplaceId:id, externalId:'9007199254740993', clientId:'mock', clientSecret:'mock', refreshToken:'mock'}
async function mockFetch(url, opts) {
  calls++
  assert.equal(opts.redirect,'error')
  if (url === 'https://api.amazon.com/auth/o2/token') return Response.json({access_token:'mock'})
  assert.equal(url,'https://advertising-api.amazon.com/v2/profiles')
  assert.equal(opts.headers.Authorization,'Bearer mock')
  return new Response('[{"profileId":9007199254740993,"countryCode":"US","accountInfo":{"marketplaceStringId":"ATVPDKIKX0DER"}}]')
}
new Function('exports','require','fetch',js)(handlers,k=>deps[k]??require(k),mockFetch)
async function check(status, changes={}) {
  const response = await handlers.POST(new NextRequest('http://localhost/',{
    method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,...changes}),
  }))
  assert.equal(response.status,status)
  assert.doesNotMatch(await response.text(),/mock|900719/)
}
async function run() {
  await check(403)
  admin=true
  await check(400,{marketplaceId:'CA'})
  await check(400,{refreshToken:''})
  active=false
  await check(409)
  assert.equal(calls,0)
  active=true
  await check(422,{externalId:'9007199254740992'})
  await check(200)
  assert.equal(calls,4)
  console.log('6 profile checks passed (mock)')
}
run().catch(e=>{console.error(e);process.exitCode=1})
