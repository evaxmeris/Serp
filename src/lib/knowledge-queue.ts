import {z} from 'zod'

export const previewLabels={
  eligible:'可尝试预览，打开时将再次核对授权与原件。',
  registration_unavailable:'原件登记信息不完整，请联系资料管理员核对。',
  size_limit:'原件超过 32 MiB，无法在线预览。',
  unsupported_format:'原件格式暂不支持在线预览。',
  refresh_required:'请刷新审核队列后重新核对。'
} as const

// 门户只接收审核所需的最少字段。旧服务的计数权限不产生预览权限。
const count=z.number().int().nonnegative().safe()
const counts=z.object({available:z.literal(true),inbox:count,pending:count}).strict()
const preview=counts.extend({
  items:z.array(z.object({
    excerptEnabled:z.literal(true).optional(),
    previewHint:z.enum(['eligible','registration_unavailable','size_limit','unsupported_format','refresh_required']).optional(),
    card_id:z.string().regex(/^[a-f0-9]{64}$/),topic:z.string().regex(/^[\p{L}\p{N} ，、（）()_-]{1,80}$/u),
    version:z.number().int().positive().safe(),status:z.enum(['inbox','pending_review'])
  }).strict()).max(25),
  offset:z.number().int().positive().max(75).multipleOf(25).optional(),
  nextCursor:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  more:z.boolean()
}).refine(q=>{
  const inbox=q.items.filter(i=>i.status==='inbox').length
  const total=q.inbox+q.pending
  const remaining=total-(q.offset??0)
  if(q.offset&&(!remaining||total>100||q.more!==!!q.nextCursor))return false
  if(q.nextCursor&&(!q.more||total>100))return false
  return q.items.every(i=>(i.status==='pending_review'||i.previewHint===undefined)&&(!i.excerptEnabled||i.previewHint==='eligible'))&&Number.isSafeInteger(total)&&new Set(q.items.map(i=>i.card_id)).size===q.items.length&&
    inbox<=q.inbox&&q.items.length-inbox<=q.pending&&q.items.length===Math.min(25,remaining)&&q.more===(remaining>25)
})
export const queueResponse=z.union([z.object({available:z.literal(false)}).strict(),counts,preview])
export type Queue=z.infer<typeof queueResponse>
