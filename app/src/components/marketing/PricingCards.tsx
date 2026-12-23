import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { startCheckout } from '../../functions/account'
import { Check } from 'lucide-react'
import { usd } from '@lovbase/core/billing'
import type { Workspace } from '@lovbase/api'
import { OFFERED_PLANS, PLANS, type Plan, type PlanSpec } from '@lovbase/core/plans'
import { useT } from '../../lib/i18n'
import { savePagePosition } from '../../lib/page-navigation'
import { workspaceName } from '../../lib/workspace'
import { track } from '../../lib/posthog'
import { Spinner } from '../ui/spinner'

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

export type Viewer = { signedIn: boolean; plan: string | null; workspace: Workspace | null; billing?: { enabled: boolean; monthly: boolean; yearly: boolean } }

/** What is on sale, plus the plan the viewer is on when that one no longer is. */
export const plansFor = (viewer?: Viewer): Plan[] =>
  viewer?.plan === 'business' ? [...OFFERED_PLANS, 'business'] : OFFERED_PLANS

export function PlanCards({ billing, compact = false, viewer }: { billing: Billing; compact?: boolean; viewer?: Viewer }) {
  const plans = plansFor(viewer)
  return (
    <div className={`grid grid-cols-1 gap-4 items-stretch ${plans.length > 2 ? 'md:grid-cols-3' : 'md:grid-cols-2 max-w-4xl mx-auto'}`}>
      {plans.map((id) => <PlanCard key={id} plan={PLANS[id]} billing={billing} compact={compact} viewer={viewer} />)}
    </div>
  )
}

function PlanCard({ plan, billing, compact, viewer }: { plan: PlanSpec; billing: Billing; compact: boolean; viewer?: Viewer }) {
  const t = useT()
  const checkout = useServerFn(startCheckout)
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
          {t('pricing.compare.recommended', 'Recommended')}
        </span>
      )}

      <div className="flex items-baseline justify-between">
        <h3 className="font-display text-[17px] font-semibold">{plan.name}</h3>
        <span className="font-mono text-[11px] text-fg-dim">{t('pricing.card.included', '{n} of usage included').replace('{n}', usd(plan.credits))}</span>
      </div>
      <p className="text-[13px] text-fg-dim mt-1.5">{tagline}</p>

      <div className="mt-5 flex items-end gap-1.5">
        <span className="font-display text-[38px] font-semibold leading-none tracking-tight">${price}</span>
        <span className="text-[13px] text-fg-dim pb-1">{price === 0 ? t('pricing.card.perMonth', '/ mo') : t('pricing.card.perWorkspace', '/ mo per workspace')}</span>
      </div>
      <p className="text-[12px] text-fg-dim mt-1.5 h-4">
        {price === 0
          ? t('pricing.card.freeForever', 'Free forever, no credit card')
          : billing === 'yearly'
            ? t('pricing.card.billedYearly', 'Billed yearly at ${total}').replace('{total}', String(price * 12))
            : t('pricing.card.billedMonthly', 'Billed monthly, cancel anytime')}
      </p>

      {/* Checkout is server-authorized; a workspace an admin put on Business already has all of Pro. */}
      {(() => {
        const cls = `mt-5 inline-flex items-center justify-center py-2.5 rounded-lg text-[13.5px] font-medium transition-colors ${
          featured ? 'bg-fg text-panel hover:opacity-85' : 'border border-edge text-fg-mid hover:text-fg hover:border-edge-strong'}`
        const choose = `${t('pricing.card.choose', 'Choose')} ${plan.name}`
        if (viewer?.signedIn && (plan.id === viewer.plan || (viewer.plan === 'business' && plan.id === 'pro')))
          return <span className="mt-5 inline-flex items-center justify-center py-2.5 rounded-lg text-[13.5px] font-medium border border-edge bg-panel-2 text-fg-dim cursor-default">{viewer?.plan === 'business' ? t('pricing.card.covered', 'Included in your plan') : t('pricing.card.current', 'Current plan')}</span>
        if (compact && plan.id !== 'free')
          return <Link to="/pricing" className={cls} onClick={() => track('billing_option_clicked', { ...props, stage: 'pricing_redirect' })}>{choose}</Link>
        if (!viewer?.signedIn) {
          return <Link to="/signup" search={plan.id === 'pro' ? { returnTo: `/pricing?plan=pro&billing=${billing}` } : {}} className={cls} onClick={() => plan.id === 'pro' && track('billing_option_clicked', { ...props, stage: 'signup_redirect' })}>{plan.id === 'free' ? t('cta.startFree', 'Start free') : choose}</Link>
        }
        if (plan.id === 'free') return <Link to="/home" className={cls}>{t('nav.workspace', 'Open workspace')}</Link>
        const { workspace } = viewer
        if (!workspace) return null
        const forName = t('pricing.card.for', 'For {name}').replace('{name}', workspaceName(workspace, t))
        if (workspace.role !== 'owner') return <span className="mt-5 text-center py-2.5 rounded-lg text-[13px] border border-edge bg-panel-2 text-fg-dim">{t('pricing.card.ownersOnly', 'An owner of {name} can subscribe').replace('{name}', workspaceName(workspace, t))}</span>
        const available = !!viewer.billing?.[billing]
        return <div>
          <button type="button" disabled={busy || !available} className={`${cls} w-full cursor-pointer disabled:opacity-70 disabled:cursor-default`}
            onClick={async () => {
              setBusy(true); setError('')
              track('billing_option_clicked', { ...props, stage: 'checkout_attempt' })
              try {
                const r = await checkout({ data: { workspaceId: workspace.id, plan: 'pro', yearly: billing === 'yearly', returnPath: `/pricing?billing=${billing}` } })
                track('billing_checkout_created', props)
                savePagePosition()
                location.href = r.url
              } catch (e) {
                track('billing_checkout_error', { ...props, error: e instanceof Error ? e.message : String(e) })
                setError(e instanceof Error ? e.message : String(e))
              }
              finally { setBusy(false) }
            }}>
            {busy && <Spinner className="mr-2 inline align-[-3px]" />}{busy ? t('billing.opening', 'Opening checkout…') : !available ? t('billing.unavailable', 'Payments coming soon') : choose}
          </button>
          <p className="mt-2 text-center text-[12px] text-fg-dim truncate">{forName}</p>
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
