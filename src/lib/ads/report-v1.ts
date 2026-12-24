import {createHash} from 'node:crypto'
// Amazon Ads Reporting v1 uses the global advertiser ID, never the numeric profile ID.
type AccountPage={nextToken?:string;advertiserAccounts:{advertiserAccountId:string;alternateIds?:{profileId?:string;countryCode?:string}[]}[]}
export function usAdvertiser(page:AccountPage,profile:string){
  const matches=page.advertiserAccounts.filter(a=>a.alternateIds?.some(p=>p.countryCode==='US'&&String(p.profileId)===profile))
  if(!/^\d+$/.test(profile)||page.nextToken||matches.length!==1||!/^amzn1\.ads-account\.[\w.-]+$/.test(matches[0].advertiserAccountId))throw Error('美国站广告账户映射不唯一或未完成')
  return matches[0].advertiserAccountId
}
export function searchRequest(page:AccountPage,profile:string,day:string){
  if(!/^\d{4}-\d\d-\d\d$/.test(day)||new Date(day).toISOString().slice(0,10)!==day)throw Error('日期无效')
  const on=(field:string,value:string)=>({on:{field,comparisonOperator:'EQUALS',not:false,values:[value]}})
  return {accessRequestedAccounts:[{advertiserAccountId:usAdvertiser(page,profile)}],reports:[{
    format:'CSV',periods:[{datePeriod:{startDate:day,endDate:day}}],
    query:{fields:['dateRange.value','campaign.id','campaign.country','campaign.name','adGroup.id','adGroup.name',
      'budgetCurrency.value','adProduct.value','searchTerm.value','metric.impressions','metric.clicks','metric.totalCost','metric.purchases','metric.sales'],
      filter:{and:{filters:[on('campaign.country','US'),on('adProduct.value','SPONSORED_PRODUCTS')]}}}
  }]}
}

type Criteria=ReturnType<typeof searchRequest>['reports'][number]
type Batch={error?:unknown[]|null;success?:{index:number;report:Partial<Criteria>&{creationDateTime?:string;completedDateTime?:string;linkedAccounts?:{advertiserAccountId:string}[];reportId:string;status:string;completedReportParts?:{url:string}[]}}[]}
export function checkedReport(batch:Batch,expected?:string){
  const entry=batch.success?.[0]
  if(batch.error?.length||batch.success?.length!==1||entry?.index!==0)throw Error('报告响应不完整')
  const report=entry.report
  if(!report?.reportId||typeof report.reportId!=='string'||(expected!==undefined&&report.reportId!==expected))throw Error('报告编号不符')
  if(!['COMPLETED','FAILED','PENDING','PROCESSING'].includes(report.status))throw Error('未知报告状态')
  return report
}
export function verifyScope(report:ReturnType<typeof checkedReport>,request:ReturnType<typeof searchRequest>){
  const wanted=request.reports[0]
  const day=report.periods?.[0]?.datePeriod
  const fields=report.query?.fields
  const filters=report.query?.filter?.and?.filters
  if(report.linkedAccounts?.length!==1||report.linkedAccounts[0].advertiserAccountId!==request.accessRequestedAccounts[0].advertiserAccountId||
    report.format!=='CSV'||report.periods?.length!==1||day?.startDate!==wanted.periods[0].datePeriod.startDate||
    day?.endDate!==wanted.periods[0].datePeriod.endDate||!Array.isArray(fields)||fields.length!==wanted.query.fields.length||
    !wanted.query.fields.every(f=>fields.includes(f))||!Array.isArray(filters)||filters.length!==2||
    !wanted.query.filter.and.filters.every(({on})=>filters.some(f=>f.on?.field===on.field&&
      f.on.comparisonOperator==='EQUALS'&&f.on.not===false&&Array.isArray(f.on.values)&&f.on.values.length===1&&f.on.values[0]===on.values[0])))
    throw Error('报告账户、期间、字段或站点筛选不符')
  return report
}
export async function requestV1(post:(path:string,body:object)=>Promise<Batch>,page:AccountPage,profile:string,day:string,prior?:string){
  const body=searchRequest(page,profile,day)
  if(prior!==undefined){
    if(!prior)throw Error('原任务编号无效')
    return verifyScope(checkedReport(await post('retrieve/reports',{reportIds:[prior]}),prior),body)
  }
  const created=checkedReport(await post('create/reports',body))
  return created.status==='COMPLETED'?verifyScope(created,body):created
}

export function parseDayCsv(text:string,day:string,fields:string[]){
  const csv=require('papaparse').parse(text,{skipEmptyLines:true}) as {data:string[][];errors:unknown[]}
  const [head,...rows]=csv.data
  if(csv.errors.length||!head||head.length!==fields.length||!fields.every(f=>head.includes(f)))throw Error('列名不匹配')
  return rows.map(values=>{
    if(values.length!==head.length)throw Error('行长度错误')
    const get=(field:string)=>values[head.indexOf(field)]
    if(get('campaign.country')!=='US'||get('budgetCurrency.value')!=='USD'||
       !['Sponsored Products','SPONSORED_PRODUCTS'].includes(get('adProduct.value'))||
       get('dateRange.value')!==day+'/'+day)throw Error('跨站或日期不匹配')
    const metric=(name:string,money=false)=>{
      const value=get('metric.'+name)
      if(!(money?/^\d+(\.\d{1,6})?$/:/^\d+$/).test(value)||!Number.isSafeInteger(Math.round(Number(value)*(money?1e6:1))))throw Error('指标无效')
      return Number(value)
    }
    return {campaignId:get('campaign.id'),campaignName:get('campaign.name'),adGroupId:get('adGroup.id'),
      adGroupName:get('adGroup.name'),searchTerm:get('searchTerm.value'),impressions:metric('impressions'),
      clicks:metric('clicks'),cost:metric('totalCost',true),purchases7d:metric('purchases'),sales7d:metric('sales',true)}
  })
}

export function dayScope(account:string,version:string,client:string,profile:string,day:string){
  return createHash('sha256').update(JSON.stringify([account,version,client,profile,day])).digest('hex')
}

// The query groups by campaign, group and exact search term within one US SP day.
// Ambiguous overlapping parts must never inflate spend or silently discard revisions.
export function daySnapshot(scope:string,rows:ReturnType<typeof parseDayCsv>,previous?:string){
  const keys=new Set<string>()
  const lines=rows.map(r=>{
    const identity=[r.campaignId,r.adGroupId,r.searchTerm]
    const key=JSON.stringify(identity)
    if(!/^\d{1,24}$/.test(r.campaignId)||!/^\d{1,24}$/.test(r.adGroupId)||!r.searchTerm.trim())
      throw Error('单日报告缺少投放归属')
    if(keys.has(key))throw Error('单日报告分组重复，无法核实花费')
    keys.add(key)
    return JSON.stringify([...identity,r.campaignName,r.adGroupName,r.impressions,r.clicks,
      Math.round(r.cost*1e6),r.purchases7d,Math.round(r.sales7d*1e6)])
  })
  const digest=createHash('sha256').update(JSON.stringify(['sp-day-v1',scope,lines.sort()])).digest('hex')
  const comparison=!previous?'首次核对':previous===digest?'与上次同日明细一致':'同日明细有变化，请复核原待办'
  return {digest,comparison}
}
