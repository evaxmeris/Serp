// 只输出汇总。店铺号一致不能替代广告账户与订单所属店铺的明确绑定。
function orderScope(rows,link,seller,configured,market){
  const sellerMatch=!seller||!configured?'unknown':seller===configured?'match':'mismatch'
  const validItems=r=>Array.isArray(r.items)&&r.items.length>0&&r.items.every(i=>
    typeof i?.sku==='string'&&i.sku.trim()&&Number.isSafeInteger(i.quantity)&&i.quantity>0)
  const linked=r=>!!link&&r.platformAccountId===link
  const verified=rows.filter(r=>sellerMatch==='match'&&seller!==market&&linked(r)&&
    r.sellerId===seller&&r.platformType==='AMAZON'&&r.platformAccount?.platformType==='AMAZON'&&
    r.platformAccount.accountId===market&&r.platformAccount.shopId===seller&&
    r.platformAccount.isActive===true&&r.platformAccount.isTest===false)
  return {sellerMatch,linked:!!link,sampled:rows.length,verified:verified.length,
    verifiedWithSku:verified.filter(validItems).length,withSku:rows.filter(validItems).length,
    linkedWithSku:rows.filter(r=>linked(r)&&validItems(r)).length}
}
module.exports={orderScope}
