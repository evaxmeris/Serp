// Amazon 异常可能包含订单、请求参数或数据库上下文。只向日志和界面输出固定文案。
const reasons={
  busy:'同步配置正在使用，等待当前任务完成',
  binding:'店铺或站点归属不一致，请核对卖家和站点',
  changed:'同步期间配置或店铺已变化，请刷新后重试',
  auth:'平台授权不可用，请检查 SP-API 授权和访问权限',
  throttle:'平台请求受限，请等待下次调度',
  network:'平台连接超时或网络异常，请稍后重试',
  platform:'平台接口暂时不可用，请稍后重试',
  incomplete:'平台数据不完整或分页异常，请复核报告',
  config:'同步配置不可用，请检查启用状态和凭据',
  unknown:'同步未完成，请核对配置和任务记录'
}
export function syncDiagnostic(platform:string,error:unknown):string{
  const message=error instanceof Error?error.message:String(error)
  if(platform!=='amazon'||Object.values(reasons).includes(message))return message
  if(/同步占用/.test(message))return reasons.busy
  if(/版本变化|同步期间|配置变化|P2034/.test(message))return reasons.changed
  if(/归属|站点|其他平台订单/.test(message))return reasons.binding
  if(/限流|HTTP 429/.test(message))return reasons.throttle
  if(/HTTP (401|403)|LWA token 获取失败 HTTP 400|invalid_grant/.test(message))return reasons.auth
  if(/HTTP 5\d\d/.test(message))return reasons.platform
  if(/timeout|timed out|fetch failed|ECONN|ETIMEDOUT/i.test(message))return reasons.network
  if(/分页|不完整|格式异常/.test(message))return reasons.incomplete
  if(/凭证|凭据|配置|解密/.test(message))return reasons.config
  return reasons.unknown
}
