'use client';

import { useEffect, useState } from 'react';
import { kinds, labels, states, type Item, type ItemPage, type Kind, type State } from '@/lib/workbench-items';

const endpoint = '/api/v1/workbench/items';
const titles = { PROJECT: '项目进度', AI: 'AI 任务' };
const button = 'rounded-md border px-3 py-2 text-sm hover:bg-muted disabled:opacity-50';
const selected = 'rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground';

export default function ItemTracker({ refresh }: { refresh: string }) {
  const [kind, setKind] = useState<Kind>('PROJECT');
  const [status, setStatus] = useState<State | ''>('');
  const [page, setPage] = useState(1);
  const [revision, reload] = useState(0);
  const [data, setData] = useState<ItemPage | null>(null);
  const [error, setError] = useState('');
  const [draft, edit] = useState<Item | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ kind, page: String(page) });
    if (status) params.set('status', status);
    setError('');
    setData(null);
    fetch(endpoint + '?' + params, { signal: controller.signal, cache: 'no-store' })
      .then(async res => {
        const json = await res.json();
        if (controller.signal.aborted) return;
        if (json.code === 'MIGRATION_REQUIRED' || json.code === 'CLIENT_NOT_READY')
          setError('当前环境尚未启用项目和 AI 任务跟踪，暂时无法查看或保存记录。其他工作台功能仍可使用。');
        else if (!res.ok || !json.success) setError(json.message || '跟踪数据加载失败');
        else if (page > 1 && !json.data.rows.length) setPage(page - 1);
        else setData(json.data);
      }).catch(() => { if (!controller.signal.aborted) setError('跟踪数据加载失败'); });
    return () => controller.abort();
  }, [kind, status, page, refresh, revision]);

  async function save(form: HTMLFormElement) {
    if (busy || !draft || !data?.canEdit) return;
    const fields = Object.fromEntries(new FormData(form));
    const payload = draft === 'new' ? { ...fields, kind } : { ...fields, id: draft.id, version: draft.version };
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(endpoint, { method: draft === 'new' ? 'POST' : 'PATCH',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const result = await response.json();
      if (!response.ok || !result.success) {
        setMessage(result.message || '保存失败');
        return;
      }
      edit(null);
      setStatus('');
      setPage(1);
      reload(n => n + 1);
      setMessage('已保存');
    } catch { setMessage('未确认保存结果，请刷新核对后再提交。'); }
    finally { setBusy(false); }
  }

  const current = draft === 'new' ? null : draft;
  const total = data ? states.reduce((n, s) => n + data.counts[s], 0) : 0;
  return (
    <section aria-label="工作跟踪" className="space-y-4 rounded-xl border bg-card p-5 text-card-foreground">
      <div className="flex flex-wrap items-center gap-2">
        {kinds.map(k => <button key={k} type="button" aria-pressed={kind === k} disabled={!!draft}
          className={kind === k ? selected : button} onClick={() => {
            setKind(k); setStatus(''); setPage(1); setMessage('');
          }}>{titles[k]}</button>)}
        {data && <span className="text-xs text-muted-foreground">{data.global ? '全部记录' : '我创建的'} · {data.canEdit ? '可编辑' : '只读'}</span>}
        {data?.canEdit && !draft && <button className={button + ' ml-auto'} onClick={() => {
          edit('new'); setMessage('');
        }}>{kind === 'PROJECT' ? '新建项目' : '登记 AI 任务'}</button>}
      </div>
      {kind === 'AI' && <p className="text-xs text-muted-foreground">登记和跟踪任务进度，保存记录不会启动 AI 执行。</p>}
      {error ? <div role="alert">{error} <button className={button} onClick={() => reload(n => n + 1)}>重试</button></div>
        : !data && <p role="status">加载跟踪记录…</p>}
      {message && <p role="status" className="text-sm">{message}</p>}
      {draft && <form className="grid gap-3 rounded-lg bg-muted/40 p-3" onSubmit={e => {
        e.preventDefault(); void save(e.currentTarget);
      }}>
        <label>名称<input required maxLength={100} name="title" defaultValue={current?.title}
          className="mt-1 block w-full rounded border bg-background p-2" /></label>
        {current && <label>状态<select name="status" defaultValue={current.status} className="ml-2 rounded border bg-background p-2">
          {states.map(s => <option key={s} value={s}>{labels[s]}</option>)}
        </select></label>}
        <label>进展与下一步<textarea name="note" maxLength={500} defaultValue={current?.note}
          className="mt-1 block w-full rounded border bg-background p-2" /></label>
        <div className="flex gap-2">
          <button className={selected} disabled={busy || !data?.canEdit}>{busy ? '保存中…' : '保存'}</button>
          <button type="button" disabled={busy} className={button} onClick={() => {
            edit(null); setMessage(''); reload(n => n + 1);
          }}>取消并刷新</button>
        </div>
      </form>}
      {data && !draft && <>
        <div className="flex flex-wrap gap-2">
          {(['', ...states] as const).map(s => <button key={s} aria-pressed={status === s}
            className={status === s ? selected : button}
            onClick={() => { setStatus(s); setPage(1); setMessage(''); }}>
            {s ? labels[s] : '全部'} {s ? data.counts[s] : total}
          </button>)}
        </div>
        {!data.rows.length && <p className="text-sm text-muted-foreground">当前范围暂无记录</p>}
        <ul className="divide-y">
          {data.rows.map(row => <li key={row.id} className="flex items-start gap-3 py-3">
            <div className="min-w-0 flex-1 break-words">
              <div className="flex flex-wrap items-center gap-2">
                <span className={row.status === 'BLOCKED' ? 'text-sm text-amber-700' : 'text-sm text-muted-foreground'}>{labels[row.status]}</span>
                <strong className="break-all">{row.title}</strong>
              </div>
              {row.note && <p className="my-1 whitespace-pre-wrap text-sm">{row.note}</p>}
              <time className="text-xs text-muted-foreground" dateTime={row.updatedAt}>
                更新于 {new Date(row.updatedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} 北京时间
              </time>
            </div>
            {data.canEdit && <button className={button} onClick={() => { edit(row); setMessage(''); }}>更新</button>}
          </li>)}
        </ul>
        {(page > 1 || data.hasMore) && <div className="flex items-center gap-3">
          <button className={button} disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</button>
          第 {page} 页
          <button className={button} disabled={!data.hasMore} onClick={() => setPage(page + 1)}>下一页</button>
        </div>}
      </>}
    </section>
  );
}
