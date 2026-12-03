/* Push notifications only. Lovbase is not an installable/offline app: no fetch handler, no caches. */

// Replace any earlier (offline-caching) worker right away; there is nothing to wait for.
self.addEventListener('install', () => { self.skipWaiting() })

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // Remove the caches the earlier PWA worker kept.
    const names = await caches.keys()
    await Promise.all(names.filter(name => name.startsWith('lovbase-')).map(name => caches.delete(name)))
    await self.clients.claim()
  })())
})

self.addEventListener('push', event => {
  let data = {}
  try { data = event.data?.json() || {} } catch { data = {} }
  const title = typeof data.title === 'string' ? data.title : 'Lovbase task completed'
  const body = typeof data.body === 'string' ? data.body : 'Your application is ready.'
  const raw = typeof data.url === 'string' ? data.url : '/home'
  let url
  try { url = new URL(raw, self.location.origin) } catch { url = new URL('/home', self.location.origin) }
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/projects/')) url = new URL('/home', self.location.origin)
  event.waitUntil(self.registration.showNotification(title, {
    body, tag: typeof data.tag === 'string' ? data.tag : undefined,
    icon: '/icons/icon-192.png', data: { url: url.href },
  }))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = new URL(event.notification.data?.url || '/home', self.location.origin)
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/projects/')) return
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const existing = windows.find(client => client.url === url.href)
    if (existing) await existing.focus()
    else await self.clients.openWindow(url.href)
  })())
})
