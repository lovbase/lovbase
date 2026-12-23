import { useCallback, useEffect, useState } from 'react'
import { useServerFn } from '@tanstack/react-start'
import type { BuildRequestRow } from '@lovbase/api'
import { buildRequestStatus, type BuildRequestStatus } from '@lovbase/core/build-requests'
import { adminBuildRequests, adminBuildRequestStatus } from '../functions/build-requests'
import { useI18n } from '../lib/i18n'
import { Button } from './ui/button'
import { Loading, LoadFailed } from './ui/loading'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

/** What people asked us to build for them, newest first. */
export function AdminBuildRequests() {
  const { t, locale } = useI18n()
  const list = useServerFn(adminBuildRequests), update = useServerFn(adminBuildRequestStatus)
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState<{ rows: BuildRequestRow[]; hasMore: boolean } | null>(null)
  const [failed, setFailed] = useState(false), [saving, setSaving] = useState<string | null>(null), [unsaved, setUnsaved] = useState(false)
  const load = useCallback(async () => {
    setFailed(false)
    try { setData(await list({ data: { offset } })) } catch { setFailed(true) }
  }, [list, offset])
  useEffect(() => { void load() }, [load])
  const label = (s: BuildRequestStatus) => ({
    new: t('requests.status.new', 'New'), talking: t('requests.status.talking', 'Talking'), building: t('requests.status.building', 'Building'),
    paid: t('requests.status.paid', 'Paid'), closed: t('requests.status.closed', 'Closed'),
  })[s]

  async function setStatus(id: string, status: BuildRequestStatus) {
    setSaving(id); setUnsaved(false)
    try { await update({ data: { id, status } }); await load() } catch { setUnsaved(true) } finally { setSaving(null) }
  }

  return (
    <section className="rounded-xl border border-edge overflow-hidden">
      <h2 className="border-b border-edge px-5 py-3 text-sm font-medium">{t('requests.title', 'Build requests')}</h2>
      {unsaved && <p role="alert" className="px-5 pt-4 text-xs text-destructive">{t('requests.updateFailed', 'The status was not updated. Please try again.')}</p>}
      {failed ? <LoadFailed className="min-h-80" onRetry={() => void load()} /> : !data ? <Loading className="min-h-80" /> : <>
        {!data.rows.length && <p className="p-5 text-sm text-fg-dim">{t('requests.empty', 'No requests yet.')}</p>}
        <div className="divide-y divide-edge">
          {data.rows.map((row) => (
            <article key={row.id} className="space-y-3 p-5 text-sm">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-medium">{row.email}</span>
                <time className="text-xs text-fg-dim">{new Date(row.created_at).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en')}</time>
                <a href={`mailto:${encodeURIComponent(row.email)}`} className="text-xs underline underline-offset-4">{t('requests.reply', 'Reply by email')}</a>
                <Select value={row.status} disabled={saving !== null} onValueChange={(next) => { if (next) void setStatus(row.id, next) }}>
                  <SelectTrigger aria-label={t('feedback.status', 'Status')} className="ml-auto border-edge bg-panel text-xs">
                    <SelectValue>{(value) => label(value as BuildRequestStatus)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>{buildRequestStatus.options.map((s) => <SelectItem key={s} value={s}>{label(s)}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <p className="whitespace-pre-wrap break-words">{row.need}</p>
            </article>
          ))}
        </div>
        {(offset > 0 || data.hasMore) && (
          <div className="flex justify-end gap-3 border-t border-edge px-5 py-3">
            <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => { setData(null); setOffset((n) => Math.max(0, n - 20)) }}>{t('feedback.previous', 'Previous')}</Button>
            <Button size="sm" variant="ghost" disabled={!data.hasMore} onClick={() => { setData(null); setOffset((n) => n + 20) }}>{t('feedback.next', 'Next')}</Button>
          </div>
        )}
      </>}
    </section>
  )
}
