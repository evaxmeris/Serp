import {inspectSelection} from '../src/lib/ads/bid-selection'
const row={adAccountId:'a',action:'RAISE_BID',overrideAction:null,bid:0.4,actionBid:0.43,
  overrideBid:null,amazonCampaignId:'c',adGroupId:'g',externalId:'k',state:'ENABLED'}
test('selection is scoped, offline and honors manual changes',()=>{
  expect(inspectSelection('b',[row])).toBeNull()
  expect(inspectSelection('a',[{...row,overrideAction:'LOWER_BID',overrideBid:0.35}]))
    .toMatchObject({lower:1,raise:0,dryRun:true,executable:false})
})
test('conflicts and missing or inconsistent bids never count as ready',()=>{
  expect(inspectSelection('a',[row,{...row,action:'PAUSE'}])?.duplicate).toBe(2)
  for(const diff of [{bid:null},{actionBid:null},{overrideBid:0.35},{state:'PAUSED'},{externalId:null}])
    expect(inspectSelection('a',[{...row,...diff}])?.invalid).toBe(1)
  expect(inspectSelection('a',Array.from({length:61},(_,i)=>({...row,externalId:String(i)})))?.raise).toBe(61)
})

test('campaign negatives and new keywords are deduplicated at their own scopes',()=>{
  const neg={...row,action:'NEGATE',keywordText:'one two'}
  const create={...neg,action:'EXPAND',matchType:'EXACT'}
  const check=(rows:Parameters<typeof inspectSelection>[1])=>inspectSelection('a',rows)
  expect(check([neg,{...neg,adGroupId:'other',keywordText:' ONE  TWO '}])?.duplicate).toBe(2)
  expect(check([create,{...create,action:'CREATE'}])?.duplicate).toBe(2)
  expect(check([neg,create,{...create,matchType:'BROAD'}])?.other).toBe(3)
  expect(check([{...create,actionBid:null}])?.invalid).toBe(1)
})

test('preflight gives bounded row diagnostics without keyword contents',()=>{
  const rows=Array.from({length:25},(_,i)=>({...row,externalId:String(i),actionBid:null,keywordText:'fixture'}))
  const result=inspectSelection('a',rows)!
  expect(result.invalid).toBe(25)
  expect(result.issues).toHaveLength(20)
  expect(result.issues[0]).toEqual({line:1,reason:'当前或最终出价无效'})
  expect(JSON.stringify(result)).not.toContain('fixture')
})

test('preflight rejects non-exportable actions including manual keep',()=>{
  for(const overrideAction of ['KEEP','UNKNOWN','']){
    const result=inspectSelection('a',[{...row,overrideAction}])!
    expect(result.invalid).toBe(1)
    expect(result.other).toBe(0)
    expect(result.issues[0].line).toBe(1)
  }
})
