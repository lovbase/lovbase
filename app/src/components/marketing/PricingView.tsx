import { CheckoutNotice } from '../CheckoutNotice'
import { useRouter } from '@tanstack/react-router'
import { useCallback, useEffect } from 'react'
import { Check, ChevronDown, Minus } from 'lucide-react'
import { installPricingBackGuard, pageMemory } from '../../lib/page-navigation'
import { GITHUB_URL } from '../../lib/github'
import { CREDIT_PACKS, FREE_WELCOME_CREDITS, PLANS, type Plan } from '@lovbase/core/plans'
import { TIERS, USAGE_PRICES, type Tier } from '@lovbase/core/billing'
import { useT } from '../../lib/i18n'
import { BillingToggle, PlanCards, fmtCount, fmtStorage, plansFor, yearlySavingPct, type Billing, type Viewer } from './PricingCards'
import {
  Container,
  MarketingFooter,
  MarketingHeader,
  PrimaryLink,
  SectionHead,
} from './MarketingChrome'

type T = ReturnType<typeof useT>
type Cell = string | boolean
type Row = { label: string; note?: string; values: Record<Plan, Cell> }

// Numbers come from plans.ts so they can never drift; the capability rows restate that file's
// feature lists in a comparable shape.
const compareRows = (t: T): Row[] => [
  {
    label: t('pricing.compare.credits', 'Agent credits per month'),
    values: rec((p) => t('pricing.compare.credits.value', '{n} credits').replace('{n}', PLANS[p].credits.toLocaleString('en-US'))),
  },
  {
    label: t('pricing.compare.projects', 'Projects'),
    values: rec((p) => countOf(t, PLANS[p].projects)),
  },
  { label: t('pricing.compare.apps', 'Live apps'), values: rec((p) => countOf(t, PLANS[p].publishedApps)) },
  { label: t('pricing.compare.storage', 'Data storage'), values: rec((p) => fmtStorage(PLANS[p].storageMb)) },
  {
    label: t('pricing.compare.dataApi', 'App traffic included, per month'),
    note: t(
      'pricing.compare.dataApi.note',
      'Requests from your apps, and the rows they read and write. Past the allowance your apps keep running and use credits instead.',
    ),
    values: rec((p) =>
      t('pricing.compare.dataApi.value', '{requests} requests · {writes} row writes')
        .replace('{requests}', fmtCount(PLANS[p].dataApi.requests))
        .replace('{writes}', fmtCount(PLANS[p].dataApi.rowsWritten)),
    ),
  },
  { label: t('pricing.compare.tables', 'A database of its own for each project'), values: { free: true, pro: true, business: true } },
  { label: t('pricing.compare.api', 'Data API (REST)'), values: { free: true, pro: true, business: true } },
  { label: t('pricing.compare.share', 'Public share links'), values: { free: true, pro: true, business: true } },
  {
    label: t('pricing.compare.welcome', 'One-time credits for your first app'),
    values: { free: t('pricing.compare.welcome.value', '{n} credits').replace('{n}', String(FREE_WELCOME_CREDITS)), pro: false, business: false },
  },
  {
    label: t('pricing.compare.tiers', 'Model tiers'),
    values: rec((p) => tierNames(t, PLANS[p].maxTier)),
  },
  {
    label: t('pricing.compare.byok', 'Bring your own AI model key'),
    values: { free: false, pro: PLANS.pro.byok, business: PLANS.business.byok },
  },
  {
    label: t('pricing.compare.export', 'Download your database and source code'),
    values: { free: false, pro: true, business: true },
  },
  {
    label: t('pricing.compare.domain', 'Choose your app’s web address'),
    values: { free: false, pro: true, business: true },
  },
  {
    label: t('pricing.compare.members', 'Sign-in members per app'),
    values: rec((p) => countOf(t, PLANS[p].appMembers)),
  },
  {
    label: t('pricing.compare.queue', 'Priority building queue'),
    values: { free: false, pro: true, business: true },
  },
  {
    label: t('pricing.compare.support', 'Support'),
    values: {
      free: t('pricing.compare.support.free', 'Community'),
      pro: t('pricing.compare.support.pro', 'Email support'),
      business: t('pricing.compare.support.business', 'Dedicated support'),
    },
  },
]

/** "Fast, Standard" for a plan that stops at standard; every tier up to its ceiling. */
function tierNames(t: T, maxTier: Tier) {
  const label: Record<Tier, string> = {
    fast: t('pricing.tier.fast', 'Fast'), standard: t('pricing.tier.standard', 'Standard'), advanced: t('pricing.tier.advanced', 'Advanced'),
  }
  return TIERS.slice(0, TIERS.indexOf(maxTier) + 1).map((x) => label[x]).join(t('pricing.tier.sep', ', '))
}

/** A plan's cap on something, or that it has none. */
const countOf = (t: T, n: number | null) => n === null ? t('pricing.compare.members.unlimited', 'Unlimited') : String(n)

function rec(f: (p: Plan) => string): Record<Plan, Cell> {
  return { free: f('free'), pro: f('pro'), business: f('business') }
}

/** What Pro includes and what each unit costs after it, from the numbers that do the charging. */
const usageRows = (t: T) => {
  const { storageMb, dataApi } = PLANS.pro
  const usd = (n: number) => `$${n.toFixed(2)}`
  const monthly = (n: number) => t('pricing.usage.monthly', '{n} a month').replace('{n}', fmtCount(n))
  return [
    { label: t('pricing.compare.storage', 'Data storage'), included: fmtStorage(storageMb),
      after: t('pricing.usage.storage', '{usd} per GB a month').replace('{usd}', usd(USAGE_PRICES.storageGbMonth)) },
    { label: t('pricing.usage.requests.label', 'App requests'), included: monthly(dataApi.requests),
      after: t('pricing.usage.perMillion', '{usd} per million').replace('{usd}', usd(USAGE_PRICES.requestsPerM)) },
    { label: t('dataApi.rowsWritten', 'Rows written'), included: monthly(dataApi.rowsWritten),
      after: t('pricing.usage.perMillion', '{usd} per million').replace('{usd}', usd(USAGE_PRICES.rowsWrittenPerM)) },
    { label: t('dataApi.rowsRead', 'Rows read'), included: monthly(dataApi.rowsRead),
      after: t('pricing.usage.perBillion', '{usd} per billion').replace('{usd}', usd(USAGE_PRICES.rowsReadPerB)) },
    { label: t('pricing.usage.ai.label', 'AI work'), included: t('pricing.compare.credits.value', '{n} credits').replace('{n}', PLANS.pro.credits.toLocaleString('en-US')),
      after: t('pricing.usage.ai', '$0.01 per credit') },
  ]
}

const faq = (t: T): { q: string; a: string }[] => [
  {
    q: t('pricing.faq.credit.q', 'What exactly is one credit?'),
    a: t(
      'pricing.faq.credit.a',
      'One credit is one cent of usage. A request costs what it uses: a short question a credit or two, building a whole app a good deal more, and a more capable model more than a fast one. Each answer shows what it cost.',
    ),
  },
  {
    q: t('pricing.faq.outOfCredits.q', 'What happens when I run out of credits?'),
    a: t(
      'pricing.faq.outOfCredits.a',
      'Your data stays where it is and your published apps keep running on the traffic your plan includes. Building pauses until you top up, upgrade, or the next month starts: {free} credits on Free, {pro} on Pro. Only use past what your plan includes needs credits to carry on.',
    )
      .replace('{free}', String(PLANS.free.credits))
      .replace('{pro}', String(PLANS.pro.credits)),
  },
  {
    q: t('pricing.faq.ownership.q', 'Who actually owns the data?'),
    a: t(
      'pricing.faq.ownership.a',
      'You do. Every project has a database of its own, and paid plans can download all of it, together with the app’s source code, at any time.',
    ),
  },
  {
    q: t('pricing.faq.safety.q', 'What if the AI breaks something?'),
    a: t(
      'pricing.faq.safety.a',
      'It can get a change wrong, so before every change to the structure Lovbase saves a restore point. Undo it from the chat and the data goes back to that moment; anything entered since then goes back too, so undo soon after you notice.',
    ),
  },
  {
    q: t('pricing.faq.seats.q', 'Do you charge per person?'),
    a: t(
      'pricing.faq.seats.a',
      'No. On Pro as many people as you like can sign in to your apps for the same price. Free includes {n} sign-ins per app.',
    ).replace('{n}', String(PLANS.free.appMembers)),
  },
  {
    q: t('pricing.faq.subscription.q', 'Do I need a subscription?'),
    a: t(
      'pricing.faq.subscription.a',
      'No. You can stay on Free and buy credits when you need them, from ${price}. They do not expire.',
    ).replace('{price}', String(CREDIT_PACKS[0].price)),
  },
  {
    q: t('pricing.faq.selfhost.q', 'Can I host Lovbase myself?'),
    a: t(
      'pricing.faq.selfhost.a',
      'Not at the moment. Lovbase is a hosted service: we run the apps, the databases and the updates, so a small team has no servers to look after.',
    ),
  },
  {
    q: t('pricing.faq.byok.q', 'Can I use my own model key?'),
    a: t(
      'pricing.faq.byok.a',
      'Yes, on Pro. Add any OpenAI-compatible endpoint and key in Settings; the key is stored encrypted, and AI usage is then billed by your provider instead of in credits. The time it takes to build and run your app still uses a few credits.',
    ),
  },
  {
    q: t('pricing.faq.refund.q', 'How do refunds work?'),
    a: t(
      'pricing.faq.refund.a',
      'A monthly subscription can be cancelled at any time; you keep access for the current period and are not billed again. If an annual plan turns out not to fit, contact us and we will refund the unused months.',
    ),
  },
]

export function PricingView({
  viewer,
  billing = 'monthly',
  onBillingChange,
  canceled,
  sessionId,
}: {
  viewer?: Viewer
  billing?: Billing
  onBillingChange: (billing: Billing) => void
  canceled?: boolean
  sessionId?: string
}) {
  const router = useRouter()
  const t = useT()
  const goBack = useCallback(() => {
    void router.navigate({ href: pageMemory().pricingFrom(), replace: true })
  }, [router])
  const pct = yearlySavingPct()
  const PLANS_SHOWN = plansFor(viewer)
  const ROWS = compareRows(t)
  const FAQ = faq(t)

  useEffect(() => installPricingBackGuard(goBack), [goBack])

  return (
    <div className="mk min-h-screen bg-panel text-fg antialiased">
      <MarketingHeader signedIn={viewer?.signedIn} showBack onBack={goBack} />

      <section className="hero-wash border-b border-edge">
        <Container className="pt-16 sm:pt-20 pb-14 text-center">
          <p className="eyebrow uppercase tracking-[.14em]">{t('nav.pricing', 'Pricing')}</p>
          <h1 className="font-display text-[34px] sm:text-[46px] font-semibold leading-[1.1] tracking-tight text-balance mt-3">
            {t('pricing.hero.title', 'Priced for a small team')}
          </h1>
          <p className="text-[15px] leading-relaxed text-fg-mid mt-4 max-w-xl mx-auto text-balance">
            {t(
              'pricing.hero.sub',
              'Free to start. One base price covers the whole team, with no limit on projects or apps. Past what it includes, pay for what you use.',
            )}
          </p>
          <div className="mt-8 flex justify-center">
            <BillingToggle value={billing} onChange={onBillingChange} />
          </div>
        </Container>
      </section>

      <section className="py-14 sm:py-16">
        <Container>
          <CheckoutNotice key={sessionId} sessionId={sessionId} canceled={canceled}
            context={{ purchase_type: 'subscription', product: 'pro', billing_interval: billing, source: 'pricing' }} />
          <PlanCards billing={billing} viewer={viewer} />
          <p className="text-[12.5px] text-fg-dim mt-6 text-center">
            {t('pricing.note.currency', 'Prices in USD. ')}
            {pct > 0
              ? t(
                  'pricing.note.yearly',
                  'Billed yearly that works out to ${price} a month (Pro), {pct}% less than monthly. ',
                )
                  .replace('{price}', String(PLANS.pro.yearlyPrice))
                  .replace('{pct}', String(pct))
              : ''}
          </p>
        </Container>
      </section>

      {/* ── Credits explainer ── */}
      <section className="py-16 border-t border-edge">
        <Container>
          <SectionHead
            eyebrow={t('pricing.credits.eyebrow', 'Credits')}
            title={t('pricing.credits.title', 'One credit is one cent')}
            sub={t(
              'pricing.credits.sub',
              'No conversion table and no “premium requests”. Each answer shows what it used.',
            )}
            className="mx-auto text-center max-w-2xl [&>p]:mx-auto"
          />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mt-10">
            <CreditCard
              value={t('pricing.credits.metered', 'Metered')}
              title={t('pricing.credits.turn.title', 'Asking for a change')}
              body={t(
                'pricing.credits.turn.body',
                'By how much work the AI does and which model does it. Small changes cost a few cents.',
              )}
            />
            <CreditCard
              value={t('pricing.credits.metered', 'Metered')}
              title={t('pricing.credits.build.title', 'Building an app')}
              body={t(
                'pricing.credits.build.body',
                'The largest job, because it writes and runs the whole app. New accounts get {n} extra credits for their first one.',
              ).replace(
                '{n}',
                String(FREE_WELCOME_CREDITS),
              )}
            />
            <CreditCard
              value={t('pricing.credits.included', 'Included')}
              title={t('pricing.credits.free.title', 'Using what you already built')}
              body={t(
                'pricing.credits.free.body',
                'Your team opening the app and entering data is covered by the traffic in your plan. A very busy month uses credits instead of stopping.',
              )}
            />
          </div>
          {/* Packs, right under what a credit is: the question "what if I run out" arrives here,
              and the answer used to be "subscribe to the next tier up" whether or not that fit. */}
          <div className="mt-10 rounded-2xl border border-edge p-6 sm:p-7">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <p className="text-[14px] font-medium">{t('pricing.packs.title', 'Out of credits? Buy a pack')}</p>
              <p className="text-[12.5px] text-fg-dim">
                {t(
                  'pricing.packs.sub',
                  'A one-off payment. Bought credits do not expire with the period, and are only spent once the plan\u2019s monthly allowance is gone.',
                )}
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mt-5">
              {CREDIT_PACKS.map((p) => (
                <div key={p.id} className="rounded-xl border border-edge px-5 py-4">
                  <p className="text-[22px] font-semibold tabular-nums leading-none">
                    {p.credits.toLocaleString('en-US')}
                    <span className="text-[12px] text-fg-dim font-normal"> {t('pricing.credits.unit', 'credits')}</span>
                  </p>
                  <p className="text-[12.5px] text-fg-dim mt-2 tabular-nums">
                    ${p.price}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </Container>
      </section>

      {/* ── Use past the included amounts ── */}
      <section className="py-16 border-t border-edge">
        <Container>
          <SectionHead
            eyebrow={t('pricing.usage.eyebrow', 'Usage')}
            title={t('pricing.usage.title', 'Past what Pro includes, pay for what you use')}
            sub={t(
              'pricing.usage.sub',
              'No bigger plan to move up to. Extra use comes out of your credits, and with no credits left it stops, so there is never a surprise bill.',
            )}
          />
          <div className="mt-8 overflow-x-auto rounded-2xl border border-edge bg-panel">
            <table className="w-full min-w-[32rem] text-left border-collapse">
              <thead>
                <tr className="border-b border-edge text-[12.5px] text-fg-dim">
                  <th className="font-normal px-5 py-3.5 w-[38%]">{t('pricing.usage.head.what', 'What')}</th>
                  <th className="font-normal px-5 py-3.5">{t('pricing.usage.head.included', 'Included in Pro')}</th>
                  <th className="font-normal px-5 py-3.5">{t('pricing.usage.head.after', 'After that')}</th>
                </tr>
              </thead>
              <tbody>
                {usageRows(t).map((r) => (
                  <tr key={r.label} className="border-b border-edge last:border-b-0 text-[13.5px] text-fg-mid tabular-nums">
                    <th scope="row" className="font-normal px-5 py-3.5">{r.label}</th>
                    <td className="px-5 py-3.5">{r.included}</td>
                    <td className="px-5 py-3.5 text-fg">{r.after}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[12.5px] text-fg-dim mt-4">{t('pricing.usage.note', 'One project’s database can hold up to 10 GB.')}</p>
        </Container>
      </section>

      {/* ── Comparison ── */}
      <section className="py-16 border-t border-edge">
        <Container>
          <SectionHead
            eyebrow={t('pricing.compare.eyebrow', 'Compare')}
            title={t('pricing.compare.title', 'What each plan includes')}
          />
          <div className="mt-8 overflow-x-auto rounded-2xl border border-edge bg-panel">
            <table className="w-full min-w-[36rem] text-left border-collapse">
              <thead>
                <tr className="border-b border-edge">
                  <th className="font-normal text-[12.5px] text-fg-dim px-5 py-3.5 w-[38%]">
                    {t('pricing.compare.head', 'Feature')}
                  </th>
                  {PLANS_SHOWN.map((p) => (
                    <th key={p} className="px-5 py-3.5">
                      <span className="text-[13.5px] font-medium text-fg">{PLANS[p].name}</span>
                      {PLANS[p].featured && (
                        <span className="ml-2 font-mono text-[10.5px] text-fg-dim">
                          {t('pricing.compare.recommended', 'Recommended')}
                        </span>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROWS.map((r) => (
                  <tr key={r.label} className="border-b border-edge last:border-b-0">
                    <th scope="row" className="font-normal px-5 py-3.5 align-top">
                      <span className="text-[13.5px] text-fg-mid">{r.label}</span>
                      {r.note && <span className="block text-[11.5px] text-fg-dim mt-0.5">{r.note}</span>}
                    </th>
                    {PLANS_SHOWN.map((p) => (
                      <td key={p} className="px-5 py-3.5 align-top">
                        {typeof r.values[p] === 'boolean' ? (
                          r.values[p] ? (
                            <Check className="size-4 text-fg" strokeWidth={2.5} />
                          ) : (
                            <Minus className="size-4 text-fg-dim/60" />
                          )
                        ) : (
                          <span className="text-[13.5px] text-fg-mid">{r.values[p] as string}</span>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Container>
      </section>

      {/* ── FAQ ── */}
      <section className="py-16 border-t border-edge">
        <Container>
          <div className="grid lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] gap-10">
            <div>
              <SectionHead
                eyebrow={t('pricing.faq.eyebrow', 'FAQ')}
                title={t('pricing.faq.title', 'What you are probably wondering')}
              />
              <p className="text-[13px] text-fg-dim mt-5">
                {t('pricing.faq.more.before', 'Anything else?')}{' '}
                <a
                  href={`${GITHUB_URL}/issues`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-fg-mid hover:text-fg underline underline-offset-4 decoration-edge-strong"
                >
                  {t('pricing.faq.more.after', 'Ask on GitHub.')}
                </a>
              </p>
            </div>
            <div className="rounded-2xl border border-edge bg-panel divide-y divide-edge overflow-hidden">
              {FAQ.map((f) => (
                <details key={f.q} className="group">
                  <summary className="flex items-center justify-between gap-4 px-5 sm:px-6 py-4 cursor-pointer list-none [&::-webkit-details-marker]:hidden">
                    <span className="text-[14px] font-medium text-fg">{f.q}</span>
                    <ChevronDown className="size-4 shrink-0 text-fg-dim transition-transform group-open:rotate-180" />
                  </summary>
                  <p className="px-5 sm:px-6 pb-5 -mt-1 text-[13.5px] leading-relaxed text-fg-mid max-w-2xl">{f.a}</p>
                </details>
              ))}
            </div>
          </div>
        </Container>
      </section>

      <section className="border-t border-edge bg-panel-2">
        <Container className="py-20 text-center">
          <h2 className="font-display text-[26px] sm:text-[32px] font-semibold leading-tight text-balance">
            {t('pricing.cta.title', 'Build the first one free')}
          </h2>
          <p className="text-[14px] text-fg-mid mt-4">
            {t('pricing.cta.sub', 'You start with {n} credits. Get one thing your team needs working, then decide.').replace(
              '{n}',
              String(PLANS.free.credits + FREE_WELCOME_CREDITS),
            )}
          </p>
          <div className="mt-8 flex justify-center">
            <PrimaryLink to="/signup">{t('cta.startFree', 'Start free')}</PrimaryLink>
          </div>
        </Container>
      </section>

      <MarketingFooter />
    </div>
  )
}

function CreditCard({ value, unit, title, body }: { value: string; unit?: string; title: string; body: string }) {
  return (
    <div className="rounded-2xl border border-edge bg-panel p-6">
      <p className="font-display text-[30px] font-semibold leading-none tracking-tight">
        {value}
        {unit ? <span className="text-[13px] font-normal text-fg-dim ml-1.5">{unit}</span> : null}
      </p>
      <h3 className="text-[14.5px] font-medium mt-4">{title}</h3>
      <p className="text-[13px] leading-relaxed text-fg-dim mt-1.5">{body}</p>
    </div>
  )
}
