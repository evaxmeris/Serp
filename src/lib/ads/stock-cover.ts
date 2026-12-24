// 仅以 FBA 可履约数量计算。未确认到货时间的在途量不能冲抵缺口。
export function stockCover(available:number,daily:number,lead:number,buffer:number,increment=0){
  if(!Number.isSafeInteger(available)||available<0||!Number.isFinite(daily)||daily<=0||
    !Number.isSafeInteger(lead)||lead<1||!Number.isSafeInteger(buffer)||buffer<0)return null
  if(!Number.isSafeInteger(increment)||increment<0||!Number.isSafeInteger(lead+buffer))return null
  // 按录入十进制计算件数，避免 0.14 × 100 的浮点尾差误报缺货。
  const [base,exponent='0']=String(daily).split('e')
  const digits=BigInt(base.replace('.',''))
  const scale=(base.split('.')[1]?.length??0)-Number(exponent)
  const denominator=BigInt(10)**BigInt(Math.max(0,scale))
  const numerator=digits*BigInt(10)**BigInt(Math.max(0,-scale))
  const required=(days:number)=>Number((numerator*BigInt(days)+denominator-BigInt(1))/denominator)
  const demand=required(lead+buffer)
  if(!Number.isSafeInteger(demand+increment)||!Number.isFinite(available/daily))return null
  return {demand,headroom:Math.max(0,available-demand),projectedGap:Math.max(0,demand+increment-available),
    days:available/daily,gap:Math.max(0,demand-available),risk:available<required(lead)}
}
