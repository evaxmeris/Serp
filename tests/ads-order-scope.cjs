const test=require('node:test'),assert=require('node:assert/strict')
const {orderScope}=require('../scripts/ads-order-scope.cjs')
test('verified SKU coverage requires an explicit link, matching seller and active US shop',()=>{
 const shop={platformType:'AMAZON',accountId:'US',shopId:'seller',isActive:true,isTest:false}
 const order={platformType:'AMAZON',platformAccountId:'shop',sellerId:'seller',platformAccount:shop,items:[{sku:'A',quantity:1}]}
 const read=(rows,link='shop',configured='seller')=>orderScope(rows,link,'seller',configured,'US')
 const invalid=[{isTest:true},{isActive:false},{accountId:'CA'},{shopId:'US'},{platformType:'OTHER'}].map(p=>({...order,platformAccount:{...shop,...p}}))
 const result=read([order,...invalid,{...order,items:[]},{...order,platformAccountId:'other'},{...order,sellerId:null}])
 assert.equal(result.verified,2)
 assert.equal(result.verifiedWithSku,1)
 assert.equal(read([order],null).verified,0)
 assert.equal(read([order],'shop','other').verified,0)
 assert.equal(read([order],'shop',null).verified,0)
})
test('account rights never pool finance or inventory from a different role',async()=>{
 const ts=require('typescript'),lib={}
 const caps={}
 const helper=require('node:fs').readFileSync('src/lib/ads/role-capabilities.ts','utf8')
 new Function('exports',ts.transpileModule(helper,{compilerOptions:{module:1,target:9}}).outputText)(caps)
 const source=require('node:fs').readFileSync('src/lib/ads/account-permission.ts','utf8')
 new Function('exports','require',ts.transpileModule(source,{compilerOptions:{module:1,target:9}}).outputText)(lib,name=>name==='./role-capabilities'?caps:{})
 const base=['ads:view','ads:account:fixture']
 const business=['inventory:list','order:list','finance:report']
 assert.deepEqual(caps.scopedCapabilities([new Set(business)]),
   {scoped:false,orders:false,stock:false,finance:false,compareStock:false})
 assert.deepEqual(caps.scopedCapabilities([new Set([...base,...business])]),
   {scoped:true,orders:true,stock:true,finance:true,compareStock:true})
 const read=async(...roles)=>{
   const db={userRole:{findMany:async()=>roles.map(codes=>({role:{permissions:codes.map(code=>({permission:{code}}))}}))}}
   return lib.ownerCapabilities(await lib.ownerGrants(db,'operator','fixture'))
 }
 assert.deepEqual(await read(['ads:view','order:list'],['ads:account:fixture','finance:report']),
   {scoped:false,orders:false,stock:false,finance:false,compareStock:false})
 assert.deepEqual(await read([...base,'order:list'],[...base,'inventory:list','finance:report']),
   {scoped:true,orders:true,stock:true,finance:false,compareStock:false})
 assert.deepEqual(await read([...base,'order:list','finance:report'],[...base,'inventory:list']),
   {scoped:true,orders:true,stock:true,finance:true,compareStock:false})
})
