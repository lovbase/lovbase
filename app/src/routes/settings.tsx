import { createFileRoute } from '@tanstack/react-router'
import { useEffect } from 'react'
import { settingsUrl, type SettingsTab } from '../components/SettingsDialog'
import { seoNoIndex } from '../lib/seo'

/**
 * Settings are a dialog now (see SettingsDialog). This address stays because Stripe and the billing
 * portal point at it: it forwards to the home page with the dialog open on the right tab, keeping
 * the query (checkout ids).
 */
export const Route = createFileRoute('/settings')({
  component: SettingsRedirect,
  head: () => seoNoIndex('Settings · Lovbase'),
})

function SettingsRedirect() {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const tab: SettingsTab = params.has('checkout') || params.has('canceled') || !window.location.search && document.referrer.includes('stripe.com')
      ? 'billing' : 'account'
    window.location.replace(settingsUrl(tab, params.toString()))
  }, [])
  return <div className="min-h-screen bg-ink" />
}
