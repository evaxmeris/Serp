// 平台大整数编号不能先经 JS Number 舍入。旧运行时无法还原时拒绝归档。
export function parseReportRows(text:string){
  const rows=JSON.parse(text,(key:string,value:unknown,context?:{source?:string})=>{
    if((key==='campaignId'||key==='adGroupId')&&typeof value==='number')
      return context?.source??(Number.isSafeInteger(value)?String(value):null)
    return value
  })
  if(!Array.isArray(rows))throw Error('无效报告')
  return rows
}
