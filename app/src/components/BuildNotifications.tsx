import { useEffect, useRef, useState } from 'react'
import { useServerFn } from '@tanstack/react-start'
import { Link } from '@tanstack/react-router'
import { Bell, Check, CircleAlert, X } from 'lucide-react'
import { myNotifications, readAllNotifications, readNotifications } from '../functions/feedback'
import { useT } from '../lib/i18n'
import { claimBuildNotification, noticeHint, noticeIsRecent, noticeOpensChat, noticeShownHere, noticeSubject, noticeTitle, type NoticePlace } from '../lib/build-notifications'
import { useSse } from '../lib/sse'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { useToastManager } from './ui/toast'
import { ROW_OFF, SIDEBAR_ROW } from '../lib/sidebar-row'

type Notice = Awaited<ReturnType<typeof myNotifications>>[number]

export function BuildNotifications({ userKey, expanded, here }: { userKey: string; expanded: boolean; here?: NoticePlace }) {
  const t = useT(), read = useServerFn(readNotifications), readAll = useServerFn(readAllNotifications)
  const [items, setItems] = useState<Notice[]>([]), [open, setOpen] = useState(false)
  const [visibleItems, setVisibleItems] = useState<Notice[]>([])
  const [error, setError] = useState('')
  const toasts = useToastManager()
  const shown = useRef(new Set<string>())
  const [busy, setBusy] = useState(false)
  const readingAll = useRef(false)
  const closeToasts = (ids: Iterable<string>) => { for (const id of ids) if (shown.current.delete(id)) toasts.close(id) }
  // A failed turn opens the chat with it, which may be folded away; see the project route.
  const target = (notice: Notice) => ({
    to: '/projects/$projectId' as const, params: { projectId: notice.projectId },
    search: { app: notice.appId, chat: noticeOpensChat(notice) || undefined },
  })
  const showToast = (notice: Notice) => {
    const failed = notice.kind === 'failed'
    // Already looking at the app: there is nowhere to go, unless it is to the folded chat.
    const arrived = here?.projectId === notice.projectId && here.appId === notice.appId && !noticeOpensChat(notice)
    shown.current.add(notice.id)
    toasts.add({
      id: notice.id, type: failed ? 'error' : 'success', timeout: failed ? 12_000 : 6_000,
      title: noticeTitle(t, notice),
      description: <>
        <span className="block truncate">{noticeSubject(notice)}</span>
        {failed && <span className="mt-1 block text-fg-mid">{noticeHint(t, notice)}</span>}
      </>,
      data: { action: arrived ? undefined : (
        <Button size="sm" variant="outline" nativeButton={false} render={<Link {...target(notice)} />} onClick={() => void dismiss([notice.id])}>
          {noticeOpensChat(notice) ? t('notifications.openChat', 'Open chat') : t('notifications.open', 'View app')}
        </Button>
      ) },
      onRemove: () => shown.current.delete(notice.id),
    })
  }
  const announce = useRef<(notices: Notice[]) => void>(() => {})
  announce.current = (notices) => {
    setItems(notices)
    // Read somewhere else, in another tab for one.
    closeToasts([...shown.current].filter(id => !notices.some(notice => notice.id === id)))
    if (open) {
      setVisibleItems(current => [...notices, ...current.filter(item => !notices.some(notice => notice.id === item.id))])
      return
    }
    // A hidden tab leaves its results for the tab being looked at, or for when it is looked at.
    if (document.visibilityState !== 'visible') return
    const seen = notices.filter(notice => noticeShownHere(notice, here)).map(notice => notice.id)
    if (seen.length) void dismiss(seen)
    // Push handles system notifications. The page only raises a deduplicated in-app toast.
    for (const notice of [...notices].reverse()) {
      if (seen.includes(notice.id)) continue
      if (!noticeIsRecent(notice)) continue
      if (claimBuildNotification(userKey, notice.id)) showToast(notice)
    }
  }
  const latest = useRef(items)
  latest.current = items
  // Coming back to the tab, or opening the chat, can settle what was still unread.
  useEffect(() => {
    const review = () => { if (latest.current.length) announce.current(latest.current) }
    review()
    document.addEventListener('visibilitychange', review)
    return () => document.removeEventListener('visibilitychange', review)
  }, [here?.projectId, here?.appId, here?.chatOpen])
  useSse({
    url: '/api/events?scope=notifications',
    onNotifications: (notices) => { if (Array.isArray(notices)) { setError(''); announce.current(notices) } },
    onError: () => setError(t('notifications.loadFailed', 'Could not load notifications. Retrying automatically.')),
  })

  useEffect(() => {
    if (!open || !items.length || readingAll.current) return
    readingAll.current = true
    const visibleIds = new Set(items.map(item => item.id))
    // Keep this open inbox visible while acknowledging every unread result, including older pages.
    void readAll().then(ids => {
      readingAll.current = false
      const readIds = new Set([...visibleIds, ...ids])
      setItems(current => current.filter(item => !readIds.has(item.id)))
    }).catch(() => {
      readingAll.current = false
      setError(t('notifications.readFailed', 'Could not mark notifications as read. Please try again.'))
    })
  }, [open, items, readAll, t])

  async function dismiss(ids: string[]) {
    setBusy(true)
    closeToasts(ids)
    try {
      await read({ data: { ids } })
      setItems(current => current.filter(item => !ids.includes(item.id)))
      setVisibleItems(current => current.filter(item => !ids.includes(item.id)))
    } catch { setError(t('notifications.readFailed', 'Could not mark notifications as read. Please try again.')) }
    finally { setBusy(false) }
  }
  return <>
    <button type="button" title={t('notifications.title', 'Notifications')} aria-label={`${t('notifications.title', 'Notifications')} (${items.length})`} onClick={() => { setVisibleItems(items); closeToasts([...shown.current]); setOpen(true) }}
      className={`relative w-full cursor-pointer gap-2.5 px-2.5 ${SIDEBAR_ROW} ${ROW_OFF}`}>
      <Bell className="size-4 shrink-0" />{expanded && <span>{t('notifications.title', 'Notifications')}</span>}
      {!!items.length && <span className={`${expanded ? 'ml-auto' : 'absolute right-0 top-0'} rounded-full bg-accent px-1.5 text-[10px] text-on-accent`}>{items.length === 20 ? '20+' : items.length}</span>}
    </button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[80dvh] overflow-y-auto bg-panel text-fg sm:max-w-lg">
        <DialogTitle>{t('notifications.title', 'Notifications')}</DialogTitle>
        <DialogDescription>{t('notifications.description', 'App generation results. Open an app to see the result.')}</DialogDescription>
        <NotificationSettings />
        {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
        {!visibleItems.length && <p className="py-5 text-sm text-fg-dim">{t('notifications.empty', 'No unread notifications.')}</p>}
        <div className="divide-y divide-edge">{visibleItems.map(notice => <div key={notice.id} className="flex items-start gap-3 py-3">
          {notice.kind === 'completed' ? <Check className="mt-1 size-4 shrink-0 text-emerald-600" /> : <CircleAlert className="mt-1 size-4 shrink-0 text-warn" />}
          <Link {...target(notice)} onClick={() => { setOpen(false); void dismiss([notice.id]) }} className="min-w-0 flex-1">
            <p className="text-sm font-medium">{noticeTitle(t, notice)}</p><p className="mt-1 truncate text-xs text-fg-dim">{noticeSubject(notice)}</p>
            {notice.kind === 'failed' && <p className="mt-1 text-xs text-fg-mid">{noticeHint(t, notice)}</p>}
          </Link>
          <button type="button" disabled={busy} aria-label={t('notifications.dismiss', 'Mark as read')} onClick={() => void dismiss([notice.id])} className="rounded p-1 hover:bg-panel-2"><X className="size-4" /></button>
        </div>)}</div>
      </DialogContent>
    </Dialog>
  </>
}

export function NotificationSettings({ bare }: { bare?: boolean } = {}) {
  const t = useT()
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('default')
  const [enabled, setEnabled] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    const sync = async () => {
      const supported = window.isSecureContext && 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window
      if (!supported) { setPermission('unsupported'); setEnabled(false); return }
      setPermission(Notification.permission)
      const config = await fetch('/api/push/config').then((response) => response.ok ? response.json() : null).catch(() => null) as { publicKey?: string } | null
      if (!config?.publicKey) { setPermission('unsupported'); setEnabled(false); return }
      const registration = await navigator.serviceWorker.getRegistration()
      const subscription = await registration?.pushManager.getSubscription()
      if (alive) setEnabled(!!subscription)
    }
    const onFocus = () => void sync()
    void sync(); window.addEventListener('focus', onFocus)
    return () => { alive = false; window.removeEventListener('focus', onFocus) }
  }, [])
  const control = permission === 'unsupported' ? <span className="text-[13px] text-fg-dim">{t('notifications.unsupportedShort', 'Not supported here')}</span>
    : permission === 'denied' ? <span className="text-[13px] text-fg-dim">{t('notifications.deniedShort', 'Blocked in browser')}</span>
    : <Button size="sm" variant="outline" disabled={busy} onClick={async () => {
        setBusy(true); setError('')
        try {
          const registration = await navigator.serviceWorker.ready
          if (enabled && permission === 'granted') {
            const subscription = await registration.pushManager.getSubscription()
            if (subscription) {
              await fetch('/api/push/subscription', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint: subscription.endpoint }) })
              await subscription.unsubscribe()
            }
            setEnabled(false); return
          }
          const next = await Notification.requestPermission()
          setPermission(next)
          if (next !== 'granted') return
          const config = await fetch('/api/push/config').then(r => r.json()) as { publicKey?: string }
          if (!config.publicKey) throw new Error('Push is not configured')
          let subscription = await registration.pushManager.getSubscription()
          if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeKey(config.publicKey) })
          await fetch('/api/push/subscription', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(subscription.toJSON()) }).then(r => { if (!r.ok) throw new Error('subscription failed') })
          setEnabled(true)
        } catch { setError(t('notifications.permissionFailed', 'Could not enable notifications. Please try again.')) }
        finally { setBusy(false) }
      }}>{enabled && permission === 'granted' ? t('notifications.disable', 'Turn off notifications') : t('notifications.enable', 'Enable notifications')}</Button>
  if (bare) return <span className="flex flex-col items-end gap-1">{control}{error && <span role="alert" className="text-[12px] text-red-600">{error}</span>}</span>
  return <section className="space-y-3 rounded-xl border border-edge p-4">
    <h2 className="text-sm font-medium">{t('notifications.desktop', 'Push notifications')}</h2>
    <p className="text-xs leading-relaxed text-fg-dim">{t('notifications.hint', 'Get a notification when a successful build finishes, even after closing this page.')}</p>
    {permission === 'unsupported' ? <p className="text-xs text-fg-dim">{t('notifications.unsupported', 'This browser does not support notifications here.')}</p>
      : permission === 'denied' ? <p className="text-xs text-fg-dim">{t('notifications.denied', 'Notifications are blocked. Allow them in your browser’s site settings to enable reminders.')}</p>
      : control}
    {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
  </section>
}

function decodeKey(value: string) {
  const padding = '='.repeat((4 - value.length % 4) % 4)
  const bytes = atob(value.replace(/-/g, '+').replace(/_/g, '/') + padding)
  return Uint8Array.from(bytes, (char) => char.charCodeAt(0))
}
