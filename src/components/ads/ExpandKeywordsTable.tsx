'use client';

/**
 * 新建精准候选（source=EXPAND 决策行，REQ-003-5 行级部分）
 *
 * 数据：useAdsKeywords({ recommendationId, source: 'EXPAND' })——引擎「值得拓词」族的
 *       新建精准候选，唯一勾选数据源（架构 P0-7）；勾选后批量表生成 CREATE 行。
 * 交互：Checkbox 勾选即持久化（乐观更新）；点击依据文字可下钻原始行。
 * 空态：无候选时显示「本批次无新建精准候选」（铁律：不拓也是结论，不隐藏）。
 */
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { SkeletonTable } from '@/components/ui/skeleton-table';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useToast, ToastContainer } from '@/components/ui/toast';
import { useAdsKeywords, useUpdateKeyword } from '@/hooks/use-ads';
import type { AdKeywordRow } from '@/types/ads';
import { useAdsPerms, fmtBid } from './shared';

export interface ExpandKeywordsTableProps {
  recommendationId: string;
}

export async function selectCandidatePage(
  rows: Pick<AdKeywordRow, 'id' | 'isSelected' | 'updatedAt' | 'accountVersion'>[], checked: boolean,
  save: (edit: { id: string, data: { isSelected: boolean, expectedUpdatedAt: string, accountVersion?:string } }) => Promise<unknown>
) {
  const changed = rows.filter(row => !!row.isSelected !== checked);
  const results = await Promise.allSettled(changed.map(row => save({id: row.id, data: {isSelected: checked, expectedUpdatedAt: row.updatedAt, ...(row.accountVersion && {accountVersion:row.accountVersion})}})));
  const failedIds = changed.filter((_, index) => results[index].status === 'rejected').map(row => row.id);
  return {saved: changed.length - failedIds.length, failed: failedIds.length, failedIds};
}

function retryIdentity(row: AdKeywordRow) {
  return JSON.stringify([row.id, row.adAccountId, row.accountVersion, row.recommendationId, row.source,
    row.amazonCampaignId, row.adGroupId, row.externalId, row.keywordText, row.matchType,
    row.state, row.bid, row.overrideAction ?? row.action, row.overrideBid ?? row.actionBid]);
}

export async function freshRetryRows(
  expected: AdKeywordRow[], reload: () => Promise<{isError: boolean, data?: {items: AdKeywordRow[]}}>
) {
  const result = await reload();
  if (result.isError || !result.data) return null;
  const identities = new Map(expected.map(row => [row.id, retryIdentity(row)]));
  const visible = result.data.items.filter(row => identities.has(row.id));
  if (visible.length !== expected.length || new Set(visible.map(row => row.id)).size !== expected.length) return null;
  return visible.every(row => identities.get(row.id) === retryIdentity(row)) ? visible : null;
}

export function ExpandKeywordsTable({ recommendationId }: ExpandKeywordsTableProps) {
  const { hasPerm } = useAdsPerms();
  const { toast, toasts, removeToast } = useToast();
  const canEdit = hasPerm('ads:edit');
  const [page, setPage] = useState(1);

  const { data, isLoading, isError, refetch } = useAdsKeywords({
    recommendationId,
    source: 'EXPAND',
    page,
    limit: 50,
  });
  const rows = data?.items ?? [];
  const total = data?.pagination?.total ?? 0;
  const updateKeyword = useUpdateKeyword();

  const [summary, setSummary] = useState('');
  const [retry, setRetry] = useState<{expected: AdKeywordRow[], checked: boolean} | null>(null);
  const [batch, setBatch] = useState(false);
  const selected = rows.filter(row => row.isSelected).length;
  const selectPage = async (checked: boolean, expected?: AdKeywordRow[]) => {
    if (!canEdit || batch || updateKeyword.isPending) return;
    setBatch(true);
    setRetry(null);
    setSummary('');
    try {
      const visible = expected ? await freshRetryRows(expected, refetch) : rows;
      if (!visible) {
        setRetry(null);
        setSummary('未能核对全部失败项，未重复保存。请刷新本页。');
        return;
      }
      const {saved, failed, failedIds} = await selectCandidatePage(visible, checked, updateKeyword.mutateAsync);
      if (failed) setRetry({expected: visible.filter(row => failedIds.includes(row.id)), checked});
      setSummary(failed ? `已保存 ${saved} 条，${failed} 条失败，请核对后重试。` : `已保存 ${saved} 条。`);
    } finally { setBatch(false); }
  };

  const toggle = async (row: AdKeywordRow, checked: boolean) => {
    setRetry(null);
    setSummary('');
    try {
      await updateKeyword.mutateAsync({ id: row.id, data: { isSelected: checked, expectedUpdatedAt: row.updatedAt, ...(row.accountVersion && {accountVersion:row.accountVersion}) } });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      // The mutation queue refreshes the list after the last write.
    }
  };

  return (
    <Card className="animate-in fade-in-0 mt-4">
      <CardHeader className="pb-3">
        <CardTitle className="text-base">
          新建精准候选
          <span className="ml-2 text-xs font-normal text-muted-foreground">
            「值得拓词」族的行级候选，勾选后进入批量表（Create 行）· 共 {total} 条
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        {canEdit && !isError && rows.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 p-3 text-sm">
            <span>本页已选 {selected} / {rows.length}</span>
            <button type="button" disabled={batch || updateKeyword.isPending || selected === rows.length}
              onClick={() => selectPage(true)}>全选本页</button>
            <button type="button" disabled={batch || updateKeyword.isPending || !selected}
              onClick={() => selectPage(false)}>取消本页选择</button>
            {retry && !batch && (
              <button type="button" disabled={updateKeyword.isPending}
                onClick={() => selectPage(retry.checked, retry.expected)}>仅重试本页失败项</button>
            )}
            <span role="status">{batch ? '正在保存本页选择…' : summary}</span>
          </div>
        )}
        {isLoading ? (
          <SkeletonTable rows={3} cols={4} />
        ) : isError ? (
          <div className="py-8 text-center text-sm">
            <p className="text-destructive mb-2">加载失败</p>
            <button onClick={() => refetch()} className="text-primary underline">重试</button>
          </div>
        ) : rows.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            本批次无新建精准候选（不拓也是结论——族级理由见上方拓词结论表）
          </p>
        ) : (
          <div className="overflow-x-auto">
            <Table className="table-auto w-full">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">{canEdit && <span className="sr-only">勾选</span>}</TableHead>
                  <TableHead className="whitespace-nowrap">候选词</TableHead>
                  <TableHead className="whitespace-nowrap">动作</TableHead>
                  <TableHead className="whitespace-nowrap">匹配</TableHead>
                  <TableHead className="whitespace-nowrap text-right">建议竞价</TableHead>
                  <TableHead className="whitespace-nowrap">依据</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>
                      {canEdit ? (
                        <Checkbox
                          checked={row.isSelected === true}
                          onCheckedChange={(c) => toggle(row, c === true)}
                          disabled={batch || updateKeyword.isPending}
                        />
                      ) : (
                        <Badge variant={row.isSelected ? 'default' : 'outline'}>
                          {row.isSelected ? '已选' : '未选'}
                        </Badge>
                      )}
                      {row.needsReselection && row.isSelected && <span className="ml-1 text-xs font-medium text-amber-700">需重选</span>}
                    </TableCell>
                    <TableCell className="max-w-[220px] truncate font-medium" title={row.keywordText}>
                      {row.keywordText}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      <Badge variant={row.action === 'EXPAND_BROAD' ? 'secondary' : 'default'}>
                        {row.action === 'EXPAND_BROAD' ? '广泛探测' : '精准收割'}
                      </Badge>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{row.matchType}</TableCell>
                    <TableCell className="whitespace-nowrap text-right">{fmtBid(row.bid)}</TableCell>
                    <TableCell className="max-w-[260px] truncate text-xs text-muted-foreground" title={row.actionReason ?? ''}>
                      {row.actionReason ?? '待补充'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {updateKeyword.isError && (
          <p role="alert" className="p-3 text-destructive">勾选保存失败，请核对最新状态后重新勾选。</p>
        )}
        {(page > 1 || total > 50) && (
          <nav aria-label="精准候选分页" className="flex items-center justify-end gap-4 p-3 text-sm">
            <button type="button" disabled={page <= 1 || batch || updateKeyword.isPending || isLoading}
              onClick={() => { setRetry(null); setSummary(''); setPage(page - 1); }}>上一页</button>
            <span aria-live="polite">第 {page} 页</span>
            <button type="button" disabled={page * 50 >= total || batch || updateKeyword.isPending || isLoading}
              onClick={() => { setRetry(null); setSummary(''); setPage(page + 1); }}>下一页</button>
          </nav>
        )}
      </CardContent>
      <ToastContainer toasts={toasts} removeToast={removeToast} />
    </Card>
  );
}
