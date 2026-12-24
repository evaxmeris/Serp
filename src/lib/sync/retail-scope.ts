// 同一平台的订单号还有全局唯一约束。归属冲突时让插入失败，禁止覆盖原店铺。
export function retailScope(platformCode:string,platformOrderId:string,platformAccountId:string,marketplaceId:string|null){
  if(!platformAccountId.trim()||!platformOrderId.trim())throw Error('零售单缺少账户或订单编号')
  return {platformCode_platformOrderId:{platformCode,platformOrderId},platformAccountId,marketplaceId}
}

// Amazon 站点标识仅用于路由。未独立核验商户前不得作为店铺编号写入。
export function initialShopId(platformCode:string,marketplaceId:string){
  return platformCode.toLowerCase()==='amazon'?null:marketplaceId||null
}
