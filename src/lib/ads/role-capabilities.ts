// Every input set must already be scoped to one account and one active role.
export const requirements={
  scoped:['ads:view'],
  orders:['ads:view','order:list'],
  stock:['ads:view','inventory:list'],
  finance:['ads:view','order:list','finance:report'],
  compareStock:['ads:view','order:list','finance:report','inventory:list']
} as const

export function scopedCapabilities(roles:ReadonlySet<string>[]){
  const allows=(key:keyof typeof requirements)=>roles.some(role=>requirements[key].every(code=>role.has(code)))
  return {scoped:allows('scoped'),orders:allows('orders'),stock:allows('stock'),
    finance:allows('finance'),compareStock:allows('compareStock')}
}
