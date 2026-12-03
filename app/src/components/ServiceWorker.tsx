import { useEffect } from 'react'
import { registerServiceWorker } from '../lib/service-worker'

/** Registers the push-notification worker in production builds. Renders nothing. */
export function ServiceWorker() {
  useEffect(() => { if (import.meta.env.PROD) registerServiceWorker() }, [])
  return null
}
