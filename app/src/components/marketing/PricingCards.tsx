import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { requestUpgrade, startCheckout } from '../../functions/account'
import { Check } from 'lucide-react'
import { PLANS, PLAN_IDS, type PlanSpec } from '@lovbase/core/plans'
import { useT } from '../../lib/i18n'
import { savePagePosition } from '../../lib/page-navigation'
import { track } from '../../lib/posthog'

export type Billing = 'monthly' | 'yearly'

const subscriptionProps = (billing: Billing, source: string) => ({
  purchase_type: 'subscription',
  product: 'pro',
  billing_interval: billing,
  source,
})

export const priceOf = (p: PlanSpec, billing: Billing) => (billing === 'yearly' ? p.yearlyPrice : p.price)

/** 5 GB reads better than 5000 MB. */
export function fmtStorage(mb: number) {
  return mb >= 1000 ? `${Math.round(mb / 100) / 10} GB` : `${mb} MB`
}

/** 50000 → "50K", 2000000 → "2M", 1000000000 → "1B". */
export function fmtCount(n: number) {
  for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']] as const)
    if (n >= size) return `${Math.round((n / size) * 10) / 10}${unit}`
  return String(n)
}

/** Yearly discount, derived from plans.ts so the number can never drift from the price. */
export function yearlySavingPct() {
  const p = PLANS.pro
  if (!p.price) return 0
  return Math.round((1 - p.yearlyPrice / p.price) * 100)
}

export function BillingToggle({ value, onChange }: { value: Billing; onChange: (b: Billing) => void }) {
  const t = useT()
  const pct = yearlySavingPct()
  return (
    <div className="inline-flex items-center gap-3">
      <div role="tablist" aria-label={t('pricing.aria.billing', 'Billing period')} className="inline-flex p-1 rounded-xl border border-edge bg-panel-2">
        {(['monthly', 'yearly'] as const).map((b) => (
          <button key={b} type="button" role="tab" aria-selected={value === b} onClick={() => { if (b !== value) track('billing_interval_changed', { purchase_type: 'subscription', product: 'pro', billing_interval: b, source: 'pricing' }); onChange(b) }}
            className={`px-3.5 py-1.5 rounded-lg text-[13px] font-medium transition-colors cursor-pointer ${
              value === b ? 'bg-panel text-fg shadow-sm border border-edge' : 'text-fg-mid hover:text-fg border border-transparent'
            }`}>
            {b === 'monthly' ? t('pricing.billing.monthly', 'Monthly') : t('pricing.billing.yearly', 'Yearly')}
          </button>
        ))}
      </div>
      {pct > 0 && <span className="text-[12.5px] text-fg-dim">{t('pricing.billing.save', 'Save {pct}% yearly').replace('{pct}', String(pct))}</span>}
    </div>
  )
}

export type Viewer = { signedIn: boolean; plan: string | null; billing?: { enabled: boolean; monthly: boolean; yearly: boolean; packs: string[] } }

export function PlanCards({ billing, compact = false, viewer }: { billing: Billing; compact?: boolean; viewer?: Viewer }) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
      {PLAN_IDS.map((id) => <PlanCard key={id} plan={PLANS[id]} billing={billing} compact={compact} viewer={viewer} />)}
    </div>
  )
}

function PlanCard({ plan, billing, compact, viewer }: { plan: PlanSpec; billing: Billing; compact: boolean; viewer?: Viewer }) {
  const t = useT()
  const upgrade = useServerFn(requestUpgrade)
  const checkout = useServerFn(startCheckout)
  const [asked, setAsked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const price = priceOf(plan, billing)
  // plans.ts is the English source; other locales key each line by plan id and position.
  const tagline = t(`plan.${plan.id}.tagline`, plan.tagline)
  const all = plan.features.map((f, i) => t(`plan.${plan.id}.feature.${i}`, f))
  const features = compact ? all.slice(0, 3) : all
  const featured = !!plan.featured
  const source = compact ? 'landing' : 'pricing'
  const props = subscriptionProps(billing, source)

  return (
    <div className={`relative rounded-2xl border bg-panel p-6 flex flex-col h-full transition-colors ${
      featured ? 'border-edge-strong shadow-[0_1px_2px_rgba(0,0,0,.04),0_18px_40px_-26px_rgba(0,0,0,.35)] dark:shadow-[0_18px_40px_-26px_rgba(0,0,0,.9)]' : 'border-edge'
    }`}>
      {featured && (
        <span className="absolute -top-2.5 left-6 px-2 py-0.5 rounded-full bg-fg text-panel text-[11px] font-medium">
          {t('pricing.card.popular', 'Most popular')}
        </span>
      )}

      <div className="flex items-baseline justify-between">
        <h3 className="font-display text-[17px] font-semibold">{plan.name}</h3>
        <span className="font-mono text-[11px] text-fg-dim">{t('pricing.card.creditsPerMonth', '{n} credits / mo').replace('{n}', String(plan.credits))}</span>
      </div>
      <p className="text-[13px] text-fg-dim mt-1.5">{tagline}</p>

      <div className="mt-5 flex items-end gap-1.5">
        <span className="font-display text-[38px] font-semibold leading-none tracking-tight">${price}</span>
        <span className="text-[13px] text-fg-dim pb-1">{t('pricing.card.perMonth', '/ mo')}</span>
      </div>
      <p className="text-[12px] text-fg-dim mt-1.5 h-4">
        {price === 0
          ? t('pricing.card.freeForever', 'Free forever, no credit card')
          : billing === 'yearly'
            ? t('pricing.card.billedYearly', 'Billed yearly at ${total}').replace('{total}', String(price * 12))
            : t('pricing.card.billedMonthly', 'Billed monthly, cancel anytime')}
      </p>

      {/* Checkout is server-authorized; Business remains a consultation request. */}
      {(() => {
        const cls = `mt-5 inline-flex items-center justify-center py-2.5 rounded-lg text-[13.5px] font-medium transition-colors ${
          featured ? 'bg-fg text-panel hover:opacity-85' : 'border border-edge text-fg-mid hover:text-fg hover:border-edge-strong'}`
        if (compact && plan.id !== 'free' && plan.id !== viewer?.plan)
          return <Link to="/pricing" search={{ billing: 'monthly' }} className={cls} onClick={() => plan.id === 'pro' && track('billing_option_clicked', { ...props, stage: 'pricing_redirect' })}>{plan.id === 'business' ? t('billing.contact', 'Contact us') : `${t('pricing.card.choose', 'Choose')} ${plan.name}`}</Link>
        if (!viewer?.signedIn) {
          return <Link to="/signup" search={plan.id === 'pro' ? { returnTo: `/pricing?plan=pro&billing=${billing}` } : {}} className={cls} onClick={() => plan.id === 'pro' && track('billing_option_clicked', { ...props, stage: 'signup_redirect' })}>{plan.id === 'free' ? t('cta.startFree', 'Start free') : plan.id === 'business' ? t('billing.contact', 'Contact us') : `${t('pricing.card.choose', 'Choose')} ${plan.name}`}</Link>
        }
        if (plan.id === viewer.plan) {
          return <span className={`${cls} border border-edge text-fg-dim cursor-default`}>{t('pricing.card.current', 'Current plan')}</span>
        }
        if (plan.id === 'free') return <Link to="/home" className={cls}>{t('nav.workspace', 'Open workspace')}</Link>
        const available = plan.id === 'business' || !!viewer.billing?.[billing]
        return <div>
          <button type="button" disabled={asked || busy || !available} className={`${cls} w-full cursor-pointer disabled:opacity-70 disabled:cursor-default`}
            onClick={async () => {
              setBusy(true); setError('')
              track('billing_option_clicked', { ...props, stage: plan.id === 'business' ? 'contact_requested' : 'checkout_attempt' })
              try {
                if (plan.id === 'business') { await upgrade({ data: { kind: 'plan', target: plan.id, source: 'pricing' } }); setAsked(true) }
                else {
                  const r = await checkout({ data: { plan: 'pro', yearly: billing === 'yearly', returnPath: `/pricing?billing=${billing}` } })
                  track('billing_checkout_created', props)
                  savePagePosition()
                  location.href = r.url
                }
              } catch (e) {
                track('billing_checkout_error', { ...props, error: e instanceof Error ? e.message : String(e) })
                setError(e instanceof Error ? e.message : String(e))
              }
              finally { setBusy(false) }
            }}>
            {busy ? t('billing.opening', 'Opening checkout…') : asked ? t('pricing.card.asked', 'Noted, we will be in touch') : !available ? t('billing.unavailable', 'Payments coming soon') : plan.id === 'business' ? t('billing.contact', 'Contact us') : `${t('pricing.card.choose', 'Choose')} ${plan.name}`}
          </button>
          {error && <p role="alert" className="mt-2 text-[12px] text-red-500">{error}</p>}
        </div>
      })()}

      <ul className="mt-6 space-y-2.5 flex-1">
        {features.map((f) => (
          <li key={f} className="flex gap-2.5 text-[13px] text-fg-mid leading-relaxed">
            <Check className="size-3.5 mt-[3px] shrink-0 text-fg-dim" strokeWidth={2.5} />
            <span>{f}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
