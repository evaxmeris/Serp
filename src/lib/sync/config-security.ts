import type {Prisma} from '@prisma/client'
import {prisma} from '@/lib/prisma'
import {decrypt,encryptCredentials} from '@/lib/crypto-utils'
import {isDeepStrictEqual} from 'node:util'

// 实时核验设置编辑权限，不信任浏览器提交的身份或角色。
export async function mayConfigure(userId:string,tx:Prisma.TransactionClient=prisma){
  return !!await tx.userRole.findFirst({where:{userId,user:{isApproved:true,isActive:true,disabledAt:null},
    role:{isActive:true,OR:[{name:'super-admin'},{permissions:{some:{permission:{isActive:true,code:'settings:edit'}}}}]}},
    select:{id:true}})
}

// 旧版 base64 包装也是字符串，不能据此判定已完成加密迁移。
export function readSealedConfig(stored:unknown):Record<string,unknown>|null{
  if(typeof stored!=='string'||!/^(?:[a-f0-9]{2}){30,}$/i.test(stored)||
    !/^[a-f0-9]{64}$/i.test(process.env.ENCRYPTION_KEY??''))return null
  try{
    const value=JSON.parse(decrypt(stored))
    return value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length?value:null
  }catch{return null}
}
export function verifiedSealedConfig(stored:unknown,decoded:unknown){
  const value=readSealedConfig(stored)
  return value!==null&&isDeepStrictEqual(value,decoded)
}

// 已存配置解析失败时禁止覆盖。界面留空表示沿用现值。
export function sealedCredentials(stored:unknown,patch:unknown){
  if(!/^[a-f0-9]{64}$/i.test(process.env.ENCRYPTION_KEY??''))throw Error('缺少有效加密配置')
  const original=typeof stored==='string'?JSON.parse(decrypt(stored)):stored
  if(!original||typeof original!=='object'||Array.isArray(original)||!patch||typeof patch!=='object'||Array.isArray(patch))throw Error('配置格式异常')
  const next={...original}
  for(const [field,value] of Object.entries(patch)){
    if(!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(field)||field in Object.prototype||typeof value!=='string')throw Error('配置字段异常')
    if(value.trim())next[field]=value.trim()
  }
  if(!Object.keys(next).length)return {}
  const result=encryptCredentials(next)
  if(typeof result!=='string'||!/^[0-9a-f]{60,}$/i.test(result)||!isDeepStrictEqual(JSON.parse(decrypt(result)),next))throw Error('配置加密核验失败')
  return result
}

// 仅由获准的维护流程显式调用。版本不匹配、同步进行中或审计失败时不能改写。
export async function migrateAmazonConfig(actor:string,id:string,version:Date){
  return prisma.$transaction(async tx=>{
    if(!await mayConfigure(actor,tx))throw Error('权限不足')
    const row=await tx.platformSyncConfig.findFirstOrThrow({where:{id,platformCode:'amazon',isSyncing:false,updatedAt:version}})
    if(!row.credentials||typeof row.credentials!=='object'||Array.isArray(row.credentials)||
       !Object.keys(row.credentials).length)throw Error('不适用旧版迁移')
    const credentials=sealedCredentials(row.credentials,{})
    await tx.platformSyncConfig.update({where:{id,updatedAt:version,isSyncing:false},data:{credentials}})
    await tx.auditLog.create({data:{userId:actor,action:'MIGRATE_CREDENTIALS',entityType:'PlatformSyncConfig',entityId:id}})
    if(!await mayConfigure(actor,tx))throw Error('授权已变化')
  })
}
