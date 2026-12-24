import {useRawReportRow} from '@/hooks/use-ads'
jest.mock('@tanstack/react-query',()=>({useQuery:(options:unknown)=>options}))
test('raw evidence requires matching report and row and a fresh request',async()=>{
  const original=global.fetch
  const signal=new AbortController().signal
  try {
    const q=useRawReportRow('search',0) as any
    expect(q).toMatchObject({enabled:true,staleTime:0,gcTime:0,refetchOnMount:'always'})
    for(const [reportId,rowIndex] of [['target',0],['search',1],['search',0]]){
      global.fetch=jest.fn().mockResolvedValue(Response.json({data:{reportId,rowIndex,row:{sample:1}}}))
      const result=q.queryFn({signal})
      if(reportId==='search' && rowIndex===0) await expect(result).resolves.toEqual({sample:1})
      else await expect(result).rejects.toThrow('不一致')
      expect(global.fetch).toHaveBeenCalledWith('/api/v1/ads/reports/search/result?rawRow=0',{signal,cache:'no-store'})
    }
  } finally {global.fetch=original}
})
