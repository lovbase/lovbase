/**
 * Registers the service worker, which is what push notifications and the offline page run on.
 * There is nothing to ask when it updates: documents always come from the network, so the next
 * page load is the new version anyway, and a new worker takes over on its own (pwa/sw.js).
 * Browser-only: call it from an effect.
 */
export function registerServiceWorker(browser: Window = window) {
  if (!browser.isSecureContext || !('serviceWorker' in browser.navigator)) return
  void browser.navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })
    .catch(error => { console.warn('PWA registration failed', error) })
}
