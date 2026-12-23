import { useEffect, useState } from 'react'
import { useT } from '../lib/i18n'
import { registerServiceWorker } from '../lib/pwa'

/** Registers the service worker, and says so when the connection drops. Nothing else is shown. */
export function PwaStatus() {
  const t = useT()
  const [offline, setOffline] = useState(false)

  useEffect(() => {
    const sync = () => setOffline(!navigator.onLine)
    sync()
    window.addEventListener('online', sync)
    window.addEventListener('offline', sync)
    if (import.meta.env.PROD) registerServiceWorker()
    return () => {
      window.removeEventListener('online', sync)
      window.removeEventListener('offline', sync)
    }
  }, [])

  if (!offline) return null
  return (
    <aside className="fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 mx-auto max-w-md rounded-xl border border-border bg-background p-4 text-foreground shadow-lg" aria-label={t('pwa.status', 'App status')}>
      <output className="block" aria-live="polite">
        <p className="text-sm">{t('pwa.offline', "You're offline. Reconnect to continue using Lovbase.")}</p>
      </output>
    </aside>
  )
}
