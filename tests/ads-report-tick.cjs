const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {run}=require('../scripts/ads-report-tick.cjs')
const {inspect,record}=require('../scripts/ads-report-health.cjs')
const directory=t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'ads-tick-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
test('only known scheduler outcomes reach disk',async t=>{
  const dir=directory(t)
  process.env.ADS_REPORT_TICK_DEV='1'
  process.env.ADS_REPORT_TICK_TOKEN=require('node:crypto').randomBytes(32).toString('hex')
  const scope='c'.repeat(64)
  const scoped=async()=>Response.json({status:'review_required',reason:'checkpoint'},
    {status:503,headers:{'x-ads-health-scope':scope}})
  await assert.rejects(run(scoped,dir))
  assert.equal(inspect(dir,Date.now(),scope).fault,'checkpoint')
  assert.equal(inspect(dir,Date.now(),'d'.repeat(64)).fault,'missing')
  const call=(status,data)=>run(async()=>Response.json(data,{status,headers:{'x-ads-health-scope':scope}}),dir)
  for(const state of ['queued','processing','throttled']){
    assert.equal(await call(202,{status:'pending',state,retrySeconds:60}),state+' 60')
    assert.equal(inspect(dir).fault,null)
    const saved=JSON.parse(fs.readFileSync(require('node:path').join(dir,'status.json')))
    assert.equal(saved.retryUntil,state==='throttled'?saved.at+60000:undefined)
  }
  for(const retrySeconds of [0,-1,0.5,Number.MAX_SAFE_INTEGER]){
    await assert.rejects(call(202,{status:'pending',state:'throttled',retrySeconds}),/review_required/)
    assert.equal(inspect(dir).fault,'failed')
  }
  assert.equal(await call(409,{status:'busy'}),'busy')
  for(const status of [202,401,503]){
    await assert.rejects(call(status,{status:'pending',state:'private',retrySeconds:1}),/review_required/)
    assert.equal(inspect(dir).fault,status===401?'configuration':'failed')
    assert.doesNotMatch(fs.readFileSync(dir+'/status.json','utf8'),/private/)
  }
  assert.equal(await call(200,{status:'ready',empty:true,reused:false}),'empty')
  assert.equal(await call(200,{status:'ready',empty:true,reused:true}),'empty')
  assert.equal(inspect(dir).fault,null)
})
test('missing ticks, persistent queue, duplicate suppression and recovery',t=>{
  const dir=directory(t), start=Date.now(), minute=60000
  assert.deepEqual(inspect(dir),{fault:'missing',notify:true})
  assert.equal(inspect(dir).notify,false)
  record('queued',dir,start)
  assert.equal(inspect(dir,start).fault,null)
  assert.equal(inspect(dir,start+16*minute).notify,true)
  record('processing',dir,start+110*minute)
  assert.equal(inspect(dir,start+110*minute).fault,null)
  record('busy',dir,start+120*minute)
  assert.deepEqual(inspect(dir,start+120*minute),{fault:'stalled',notify:true})
  assert.equal(inspect(dir,start+120*minute).notify,false)
})
test('two lease periods of contention trigger a separate check without treating one conflict as failure',t=>{
  const dir=directory(t), start=Date.now(), minute=60000
  record('queued',dir,start)
  record('busy',dir,start+20*minute)
  assert.equal(inspect(dir,start+20*minute).fault,null)
  record('busy',dir,start+30*minute)
  assert.deepEqual(inspect(dir,start+30*minute),{fault:'locked',notify:true})
  record('ready',dir,start+31*minute)
  assert.equal(inspect(dir,start+31*minute).fault,null)
  record('failed',dir,start+32*minute)
  assert.deepEqual(inspect(dir,start+32*minute),{fault:'failed',notify:true})
})
test('report failure guidance deduplicates same reason and never records free text',async t=>{
 const dir=directory(t)
 process.env.ADS_REPORT_TICK_DEV='1'
 process.env.ADS_REPORT_TICK_TOKEN=require('node:crypto').randomBytes(32).toString('hex')
 const fail=reason=>run(async()=>Response.json({status:'review_required',reason},{status:503,headers:{'x-ads-health-scope':'d'.repeat(64)}}),dir)
 for(const reason of ['grant','checkpoint','account','reconcile','platform','private text']){
   await assert.rejects(fail(reason),/review_required/)
   const fault=reason==='private text'?'failed':reason
   assert.deepEqual(inspect(dir),{fault,notify:true})
   await assert.rejects(fail(reason),/review_required/)
   assert.deepEqual(inspect(dir),{fault,notify:false})
   for(const file of ['alert','status.json'])assert.doesNotMatch(fs.readFileSync(dir+'/'+file,'utf8'),/private text/)
 }
 record('ready',dir)
 assert.deepEqual(inspect(dir),{fault:null,notify:false})
})
test('new grant starts its own delay and alert window',t=>{
  const dir=directory(t),start=Date.now(),now=start+7200000
  const a='a'.repeat(64),b='b'.repeat(64)
  record('queued',dir,start,undefined,a)
  record('processing',dir,now,undefined,b)
  assert.equal(inspect(dir,now,b).fault,null)
  assert.equal(inspect(dir,now,a).fault,'missing')
  for(const [scope,notify] of [[a,true],[a,false],[b,true]]){
    record('failed',dir,now,'checkpoint',scope)
    assert.equal(inspect(dir,now,scope).notify,notify)
  }
  assert.throws(()=>record('ready',dir,now,undefined,'invalid'))
})
test('host pins configured grant, rejects missing or different scope and isolates alerts',async t=>{
 const dir=directory(t)
 const {expectedScope}=require('../scripts/ads-report-health.cjs')
 assert.equal(expectedScope({}),undefined)
 const digest='a'.repeat(64)
 assert.throws(()=>expectedScope({ADS_REPORT_GRANT_DIGEST:digest}),/configuration/)
 assert.throws(()=>expectedScope({ADS_REPORT_GRANT_ID:'fixture'}),/configuration/)
 const original=process.env
 process.env={...original,ADS_REPORT_GRANT_ID:'fixture',ADS_REPORT_GRANT_DIGEST:digest,ADS_REPORT_TICK_DEV:'1',
  ADS_REPORT_TICK_TOKEN:require('node:crypto').randomBytes(32).toString('hex')}
 t.after(()=>{process.env=original})
 const expected=expectedScope()
 const call=scope=>run(async(url,opts)=>{
   assert.equal(opts.headers['x-ads-expected-scope'],expected)
   return Response.json({status:'ready',empty:false,reused:false},{headers:scope?{'x-ads-health-scope':scope}:{}})
 },dir)
 for(const scope of [null,'other','b'.repeat(64)]){
   await assert.rejects(call(scope),/review_required/)
   assert.equal(inspect(dir,Date.now(),expected).fault,'configuration')
 }
 assert.equal(await call(expected),'ready')
 assert.equal(inspect(dir,Date.now(),expected).fault,null)
 for(const [scope,notify] of [['b',true],['b',false],['c',true]]){
   assert.deepEqual(inspect(dir,Date.now(),scope.repeat(64)),{fault:'missing',notify})
 }
 assert.doesNotMatch(fs.readFileSync(dir+'/status.json','utf8'),/fixture|a{64}/)
})
test('independent health command ignores a prior grant success and clears its alert after recovery',t=>{
 const home=directory(t),dir=home+'/.local/state/trade-erp/ads-report'
 const env={HOME:home,ADS_REPORT_TICK_DEV:'1',ADS_REPORT_GRANT_ID:'fixture',ADS_REPORT_GRANT_DIGEST:'d'.repeat(64)}
 const inspectHost=()=>require('node:child_process').spawnSync(process.execPath,[require.resolve('../scripts/ads-report-health.cjs')],{env,encoding:'utf8'})
 const {expectedScope}=require('../scripts/ads-report-health.cjs')
 record('verified',dir,Date.now(),undefined,expectedScope(env))
 assert.equal(inspectHost().status,0)
 env.ADS_REPORT_GRANT_ID='replacement'
 const first=inspectHost()
 assert.equal(first.status,1)
 assert.match(first.stderr,/宿主机调度/)
 assert.equal(inspectHost().stderr,'')
 record('verified',dir,Date.now(),undefined,expectedScope(env))
 assert.equal(inspectHost().status,0)
 assert.equal(fs.existsSync(dir+'/alert'),false)
 delete env.ADS_REPORT_GRANT_DIGEST
 const incomplete=inspectHost()
 assert.equal(incomplete.status,2)
 assert.match(incomplete.stderr,/委托编号和审批版本/)
})
test('explicit long throttling suppresses only stall until the first deadline, never missing ticks',t=>{
 const dir=directory(t),start=Date.now(),minute=60000
 record('throttled',dir,start,undefined,undefined,10800)
 assert.equal(inspect(dir,start+16*minute).fault,'missing')
 record('throttled',dir,start+121*minute,undefined,undefined,10800)
 assert.equal(inspect(dir,start+121*minute).fault,null)
 record('throttled',dir,start+180*minute,undefined,undefined,10800)
 assert.equal(inspect(dir,start+180*minute).fault,'stalled')
 record('verified',dir,start+181*minute)
 assert.equal(inspect(dir,start+181*minute).fault,null)
})
test('a transient worker lock cannot reset the original throttle deadline',t=>{
 const dir=directory(t),start=Date.now(),minute=60000,scope='a'.repeat(64)
 record('throttled',dir,start,undefined,scope,10800)
 record('busy',dir,start+178*minute,undefined,scope)
 record('throttled',dir,start+179*minute,undefined,scope,10800)
 assert.equal(inspect(dir,start+180*minute,scope).fault,'stalled')
 record('ready',dir,start+181*minute,undefined,scope)
 record('throttled',dir,start+182*minute,undefined,scope,10800)
 assert.equal(inspect(dir,start+182*minute,scope).fault,null)
})
test('replacing the grant during contention starts a separate throttle window',t=>{
 const dir=directory(t),start=Date.now(),minute=60000,old='1'.repeat(64),next='2'.repeat(64)
 record('throttled',dir,start,undefined,old,60)
 record('busy',dir,start+minute,undefined,old)
 record('busy',dir,start+2*minute,undefined,next)
 record('throttled',dir,start+3*minute,undefined,next,10800)
 record('throttled',dir,start+125*minute,undefined,next,10800)
 assert.deepEqual(inspect(dir,start+125*minute,next),{fault:null,notify:false})
 assert.equal(inspect(dir,start+125*minute,old).fault,'missing')
})
test('daily health distinguishes Pacific midnight, adjacent windows and legacy scheduler',t=>{
 const {expectedScope,healthDir}=require('../scripts/ads-report-health.cjs')
 const env={ADS_REPORT_GRANT_ID:'fixture',ADS_REPORT_GRANT_DIGEST:'a'.repeat(64)}
 const today={...env,ADS_REPORT_WINDOW:'today'},yesterday={...env,ADS_REPORT_WINDOW:'yesterday'}
 const before=new Date('2026-12-24T07:59:59Z'),after=new Date('2026-12-24T08:00:00Z')
 assert.notEqual(expectedScope(today,before),expectedScope(today,after))
 assert.notEqual(expectedScope(today,before),expectedScope(yesterday,after))
 assert.equal(expectedScope(env,before),expectedScope(env,after))
 assert.throws(()=>expectedScope({ADS_REPORT_WINDOW:'today'}))
 assert.throws(()=>expectedScope({...env,ADS_REPORT_WINDOW:'../'}))
 const dir=directory(t)
 record('ready',healthDir(dir,today),+after,undefined,expectedScope(today,after))
 assert.equal(inspect(healthDir(dir,yesterday),+after,expectedScope(yesterday,after)).fault,'missing')
 assert.equal(inspect(dir,+after,expectedScope(env,after)).fault,'missing')
})
test('daily monitor never reports weekly success and deduplicates alerts per window',t=>{
 const home=directory(t),dir=home+'/.local/state/trade-erp/ads-report'
 const env={HOME:home,ADS_REPORT_TICK_DEV:'1',ADS_REPORT_GRANT_ID:'fixture',ADS_REPORT_GRANT_DIGEST:'d'.repeat(64)}
 const {expectedScope,healthDir}=require('../scripts/ads-report-health.cjs')
 const inspectHost=()=>require('node:child_process').spawnSync(process.execPath,[require.resolve('../scripts/ads-report-health.cjs')],{env,encoding:'utf8'})
 record('ready',dir,Date.now(),undefined,expectedScope(env))
 for(const [window,label] of [['today',/美西今天/],['yesterday',/美西昨天/]]){
   env.ADS_REPORT_WINDOW=window
   assert.match(inspectHost().stderr,label)
   assert.equal(inspectHost().stderr,'')
   record('ready',healthDir(dir,env),Date.now(),undefined,expectedScope(env))
   assert.equal(inspectHost().status,0)
 }
 delete env.ADS_REPORT_WINDOW
 assert.equal(inspectHost().status,0)
})

test('review-only development entry binds loopback and overrides inherited scheduling switches',()=>{
  const command=require('../package.json').scripts['dev:ads-review']
  const args=command.split(' ')
  assert.deepEqual(args.slice(3),['npm','run','dev','--','-H','127.0.0.1','-p','3001'])
  assert.deepEqual(Object.fromEntries(args.slice(0,3).map(item=>item.split('='))),{
    ADS_REPORT_GRANTS_DEV:'1',ADS_REPORT_TICK_DEV:'0',ADS_REPORT_DAY_DEV:'0'
  })
})

test('explicit daily run binds both windows and isolates weekly state',async t=>{
  const {runDays}=require('../scripts/ads-report-tick.cjs')
  const {expectedScope,healthDir}=require('../scripts/ads-report-health.cjs')
  const dir=directory(t)
  const env={ADS_REPORT_TICK_DEV:'1',ADS_REPORT_DAY_DEV:'1',ADS_REPORT_TICK_TOKEN:'b'.repeat(64),
    ADS_REPORT_GRANT_ID:'test',ADS_REPORT_GRANT_DIGEST:'a'.repeat(64)}
  const scopes=[]
  const request=async(url,options)=>{
    const scope=options.headers['x-ads-expected-scope']
    scopes.push(scope)
    return Response.json({status:'ready',empty:false,reused:true},{headers:{'x-ads-health-scope':scope}})
  }
  for(const override of [{NODE_ENV:'production'},{ADS_REPORT_TICK_DEV:'0'},{ADS_REPORT_DAY_DEV:'0'}])
    assert.equal(await runDays(request,dir,{...env,...override}),'disabled')
  await assert.rejects(runDays(request,dir,{...env,ADS_REPORT_WINDOW:'today'}))
  await assert.rejects(runDays(request,dir,{...env,ADS_REPORT_GRANT_ID:''}))
  assert.deepEqual(scopes,[])
  assert.equal(await runDays(request,dir,env),'yesterday verified\ntoday verified')
  for(const window of ['yesterday','today']){
    const options={...env,ADS_REPORT_WINDOW:window}
    assert.equal(scopes.shift(),expectedScope(options))
    assert.equal(inspect(healthDir(dir,options),Date.now(),expectedScope(options)).fault,null)
  }
  assert.equal(inspect(dir).fault,'missing')
  assert.equal(env.ADS_REPORT_WINDOW,undefined)
  for(const busy of [true,false]){
    let count=0
    const stop=async(_,options)=>{
      count++
      return Response.json(busy?{status:'busy'}:{status:'pending',state:'throttled',retrySeconds:90},
        {status:busy?409:202,headers:{'x-ads-health-scope':options.headers['x-ads-expected-scope']}})
    }
    assert.equal(await runDays(stop,dir,env),busy?'yesterday busy':'yesterday throttled 90')
    assert.equal(count,1)
  }
})

test('combined daily health requires explicit configuration and diagnoses both dates independently',t=>{
  const env={HOME:directory(t),ADS_REPORT_TICK_DEV:'1',ADS_REPORT_GRANT_ID:'fixture',ADS_REPORT_GRANT_DIGEST:'d'.repeat(64)}
  const check=()=>require('node:child_process').spawnSync(process.execPath,[require.resolve('../scripts/ads-report-health.cjs'),'--days'],{env,encoding:'utf8'})
  assert.equal(check().status,2)
  env.ADS_REPORT_DAY_DEV='1'
  const first=check()
  assert.equal(first.status,1)
  assert.match(first.stderr,/美西昨天/)
  assert.match(first.stderr,/美西今天/)
  assert.doesNotMatch(first.stderr,/七日归因/)
  assert.equal(check().stderr,'')
  env.ADS_REPORT_WINDOW='today'
  assert.equal(check().status,2)
})

test('daily status is read only and distinguishes old receipts, pending and empty',t=>{
 const env={HOME:directory(t),ADS_REPORT_TICK_DEV:'1',ADS_REPORT_DAY_DEV:'1',ADS_REPORT_GRANT_ID:'fixture',ADS_REPORT_GRANT_DIGEST:'d'.repeat(64)}
 const {healthDir,expectedScope}=require('../scripts/ads-report-health.cjs')
 const check=()=>require('node:child_process').spawnSync(process.execPath,[require.resolve('../scripts/ads-report-health.cjs'),'--days','--status'],{env,encoding:'utf8'})
 const save=(window,state,when=new Date())=>{
   const options={...env,ADS_REPORT_WINDOW:window}
   record(state,healthDir(env.HOME+'/.local/state/trade-erp/ads-report',options),Date.now(),undefined,expectedScope(options,when))
 }
 env.ADS_REPORT_TICK_DEV="0"
 assert.equal(check().status,2)
 env.ADS_REPORT_TICK_DEV="1"
 save('today','verified',new Date('2001-01-01'))
 save('yesterday','empty')
 const missing=check()
 assert.equal(missing.status,1)
 assert.match(missing.stdout,/返回空报表/)
 assert.doesNotMatch(missing.stdout,/已核验|fixture/)
 assert.equal(require('node:fs').existsSync(env.HOME+'/.local/state/trade-erp/ads-report/today/alert'),false)
 save('today','processing')
 assert.equal(check().status,1)
 assert.match(check().stdout,/生成中/)
 save('today','ready')
 assert.equal(check().status,0)
 assert.match(check().stdout,/已归档/)
})

test('a Pacific midnight reply cannot overwrite the new day or start a mixed pair',async t=>{
 const {runDays}=require('../scripts/ads-report-tick.cjs')
 const {healthDir,expectedScope}=require('../scripts/ads-report-health.cjs')
 const env={ADS_REPORT_TICK_DEV:'1',ADS_REPORT_DAY_DEV:'1',ADS_REPORT_TICK_TOKEN:'b'.repeat(64),
   ADS_REPORT_GRANT_ID:'fixture',ADS_REPORT_GRANT_DIGEST:'a'.repeat(64)}
 const options={...env,ADS_REPORT_WINDOW:'yesterday'}
 const dir=directory(t),target=healthDir(dir,options)
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-07-01T06:59:59Z')})
 for(const failure of [false,true]){
   t.mock.timers.tick(86400000)
   let calls=0
   await assert.rejects(runDays(async(_,init)=>{
     calls++
     const scope=init.headers['x-ads-expected-scope']
     t.mock.timers.tick(1000)
     record('processing',target,Date.now(),undefined,expectedScope(options))
     if(failure)throw Error('timeout')
     return Response.json({status:'ready',empty:false,reused:true},{headers:{'x-ads-health-scope':scope}})
   },dir,env),/review_required/)
   assert.equal(calls,1)
   assert.equal(inspect(target,Date.now(),expectedScope(options),true).state,'processing')
   t.mock.timers.tick(86399000)
 }
})

test('midnight between two windows stops before issuing another request',async t=>{
 const dir=directory(t)
 const env={ADS_REPORT_TICK_DEV:'1',ADS_REPORT_TICK_TOKEN:'b'.repeat(64),
   ADS_REPORT_GRANT_ID:'fixture',ADS_REPORT_GRANT_DIGEST:'a'.repeat(64),ADS_REPORT_WINDOW:'today'}
 let calls=0
 await assert.rejects(run(async()=>{calls++},dir,env,new Date('2001-01-01')),/review_required/)
 assert.equal(calls,0)
 assert.deepEqual(fs.readdirSync(dir),[])
})

test('daily scopes use Pacific calendar days through short and long days',()=>{
 const {expectedScope}=require('../scripts/ads-report-health.cjs')
 const env={ADS_REPORT_GRANT_ID:'fixture',ADS_REPORT_GRANT_DIGEST:'a'.repeat(64)}
 for(const [instant,day,previous] of [
   ['2026-03-09T07:01:00Z','2026-03-09','2026-03-08'],
   ['2026-11-02T07:59:59Z','2026-11-01','2026-10-31'],
   ['2026-11-02T08:00:00Z','2026-11-02','2026-11-01']
 ]){
   for(const [window,date] of [['today',day],['yesterday',previous]]){
     const scope=require('node:crypto').createHash('sha256').update(JSON.stringify(
       ['report-day-v1','fixture',env.ADS_REPORT_GRANT_DIGEST,window,date])).digest('hex')
     assert.equal(expectedScope({...env,ADS_REPORT_WINDOW:window},new Date(instant)),scope)
   }
 }
})
