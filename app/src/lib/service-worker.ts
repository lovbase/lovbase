/** Registers the push-notification worker. Browser-only; call it from an effect. */
export function registerServiceWorker(browser: Window = window) {
  if (!browser.isSecureContext || !('serviceWorker' in browser.navigator)) return
  void browser.navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })
    .catch(error => { console.warn('Service worker registration failed', error) })
}
