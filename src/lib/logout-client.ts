// 仅确认本浏览器的退出响应，不据此推断其他设备或服务端令牌已撤销。
export async function confirmBrowserLogout(){
  try{
    const response=await fetch('/api/auth/logout',{
      method:'POST',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000)
    })
    return response.ok&&(await response.json())?.success===true
  }catch{return false}
}
