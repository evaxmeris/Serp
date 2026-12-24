import ExcelJS from 'exceljs'
import {generateBulkTable,BULK_HEADERS} from '@/lib/ads/bulk-table'
import type {AdKeywordRow} from '@/types/ads'
const row={amazonCampaignId:'c',adGroupId:'g',externalId:'k',matchType:'EXACT',
  keywordText:'sample',state:'ENABLED',bid:0.4,actionBid:0.43} as AdKeywordRow
test('xlsx keeps final engine and manual bids without a second multiplier',async()=>{
  const {buffer}=await generateBulkTable([{row,action:'RAISE_BID'},
    {row:{...row,externalId:'b',overrideBid:0.36},action:'LOWER_BID'}])
  const wb=new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0])
  const col=BULK_HEADERS.indexOf('Bid')+1
  expect([2,3].map(n=>wb.worksheets[0].getRow(n).getCell(col).value)).toEqual([0.43,0.36])
})
test('reject missing prices, wrong direction and paused targets',async()=>{
  for(const change of [{actionBid:null},{bid:null},{actionBid:0.35},{state:'PAUSED'}])
    await expect(generateBulkTable([{row:{...row,...change},action:'RAISE_BID'}])).rejects.toThrow('自检失败')
})
