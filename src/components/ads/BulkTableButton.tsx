'use client';

import { downloadBulk } from '@/lib/ads/bulk-download';
import { useState, useLayoutEffect, useRef } from 'react';
import { AlertTriangle, FileSpreadsheet, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useToast, ToastContainer } from '@/components/ui/toast';
import { useGenerateBulkTable, type AdsApiError } from '@/hooks/use-ads';
import { useAdsPerms } from './shared';

export interface BulkTableButtonProps {
  accountId: string;
  accountVersion?: string;
  recommendationId: string;
}

export function BulkTableButton({ accountId, accountVersion, recommendationId }: BulkTableButtonProps) {
  const { toast, toasts, removeToast } = useToast();
  const { canEdit } = useAdsPerms();
  const generate = useGenerateBulkTable();

  const [confirmEmptyOpen, setConfirmEmptyOpen] = useState(false);
  const [selfCheckDetails, setSelfCheckDetails] = useState<unknown>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /** 首次请求不传 confirmEmpty；E6 → 确认弹窗 → 重发 confirmEmpty:true */
  async function handleGenerate(confirmEmpty = false) {
    try {
      const res = await generate.mutateAsync({ accountId, accountVersion, recommendationId, confirmEmpty });
      if (!mounted.current) return;
      downloadBulk(res.file, recommendationId);
      toast.success(
        `批量表已生成：关闭 ${res.stats.close} / 改价 ${res.stats.bidChange} / 否定 ${res.stats.negate} / 新建 ${res.stats.create}`
      );
    } catch (e) {
      if (!mounted.current) return;
      const err = e as AdsApiError;
      // E6：无勾选动作 → 确认弹窗
      if (err?.code === 'EMPTY_LIST') {
        setConfirmEmptyOpen(true);
        return;
      }
      // E5：批量表自检失败 → 缺 ID 行明细 Dialog
      if (err?.code === 'BULK_SELF_CHECK_FAILED') {
        setSelfCheckDetails(err?.details ?? err?.message);
        toast.error(err?.message || '批量表自检失败');
        return;
      }
      toast.error(err?.message || '生成批量表失败');
    }
  }

  if (!canEdit) return null;

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={() => handleGenerate(false)} disabled={generate.isPending} size="sm">
          {generate.isPending ? (
            <Loader2 className="mr-1 size-4 animate-spin" />
          ) : (
            <FileSpreadsheet className="mr-1 size-4" />
          )}
          {generate.isPending ? '正在生成批量表…' : '生成并下载批量表(xlsx)'}
        </Button>
      </div>

      {/* R3 使用说明常驻提示 */}
      <p className="max-w-xl text-xs leading-relaxed text-muted-foreground">
        ⚠ 执行前请先到亚马逊后台「批量操作」下载现有表格：(1) 作回滚备份 (2)
        核对列名（中文列名/列序不同则按你的模板重排）。
      </p>

      {/* E6：空清单确认弹窗 */}
      <ConfirmationDialog
        open={confirmEmptyOpen}
        onOpenChange={setConfirmEmptyOpen}
        title="执行清单为空"
        description="当前没有已勾选的执行动作，确认生成空表？"
        confirmText="确认生成空表"
        cancelText="取消"
        loading={generate.isPending}
        onConfirm={() => {
          setConfirmEmptyOpen(false);
          handleGenerate(true);
        }}
      />

      {/* E5：批量表自检失败明细（缺 ID 行，≤20 行；Dialog 必带 key prop） */}
      {selfCheckDetails !== null && (
        <Dialog key="bulk-self-check" open onOpenChange={(open) => !open && setSelfCheckDetails(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <AlertTriangle className="size-4 text-destructive" />
                批量表自检失败
              </DialogTitle>
              <DialogDescription>
                请检查重复目标、标识、投放状态及最终出价，修正后重新生成。
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-72 overflow-y-auto rounded-md border border-border text-sm">
              {Array.isArray(selfCheckDetails) ? (
                <ul className="divide-y divide-border">
                  {selfCheckDetails.slice(0, 20).map((d, i) => (
                    <li key={i} className="px-3 py-1.5 break-all">
                      {typeof d === 'string' ? d : d?.message ?? JSON.stringify(d)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="px-3 py-2 text-muted-foreground">
                  {typeof selfCheckDetails === 'string' ? selfCheckDetails : JSON.stringify(selfCheckDetails)}
                </p>
              )}
            </div>
            <DialogFooter>
              <Button onClick={() => setSelfCheckDetails(null)}>知道了</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      <ToastContainer toasts={toasts} removeToast={removeToast} />
    </div>
  );
}
