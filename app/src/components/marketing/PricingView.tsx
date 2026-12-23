import { CheckoutNotice } from '../CheckoutNotice'
import { useRouter } from '@tanstack/react-router'
import { useCallback, useEffect } from 'react'
import { Check, ChevronDown, Minus } from 'lucide-react'
import { installPricingBackGuard, pageMemory } from '../../lib/page-navigation'
import { GITHUB_URL, LICENSE_NAME, LICENSE_URL } from '../../lib/github'
import {
  FREE_WELCOME_CREDITS, OVERAGE_APP_RESERVE, OVERAGE_DEFAULT_LIMIT, OVERAGE_MIN_INVOICE, PLANS, type Plan,
} from '@lovbase/core/plans'
import { TIERS, USAGE_PRICES, usd, type Tier } from '@lovbase/core/billing'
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
/** Business is shown only to a workspace that has it, and has everything Pro does unless its own cell says otherwise. */
type Row = { label: string; note?: string; values: { free: Cell; pro: Cell; business?: Cell } }

// Numbers come from plans.ts so they can never drift; the capability rows restate that file's
// feature lists in a comparable shape.
const compareRows = (t: T): Row[] => [
  { label: t('pricing.compare.usage', 'Usage included per month'), values: rec((p) => usd(PLANS[p].credits)) },
  {
    label: t('pricing.compare.past', 'Past the included usage'),
    values: {
      free: t('pricing.compare.past.free', 'Building waits for next month'),
      pro: t('pricing.compare.past.pro', 'Pay for what you use, up to your limit'),
      business: t('pricing.compare.past.free', 'Building waits for next month'),
    },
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
      'Requests from your apps, and the rows they read and write. On Pro, apps past it keep running and the rest counts as usage.',
    ),
    values: rec((p) =>
      t('pricing.compare.dataApi.value', '{requests} requests · {writes} row writes')
        .replace('{requests}', fmtCount(PLANS[p].dataApi.requests))
        .replace('{writes}', fmtCount(PLANS[p].dataApi.rowsWritten)),
    ),
  },
  { label: t('pricing.compare.tables', 'A database of its own for each project'), values: { free: true, pro: true } },
  { label: t('pricing.compare.api', 'Data API (REST)'), values: { free: true, pro: true } },
  { label: t('pricing.compare.share', 'Public share links'), values: { free: true, pro: true } },
  {
    label: t('pricing.compare.welcome', 'One-time extra for your first app'),
    values: { free: usd(FREE_WELCOME_CREDITS), pro: false },
  },
  {
    label: t('pricing.compare.tiers', 'Model tiers'),
    values: rec((p) => tierNames(t, PLANS[p].maxTier)),
  },
  {
    label: t('pricing.compare.byok', 'Bring your own AI model key'),
    values: { free: false, pro: PLANS.pro.byok },
  },
  {
    label: t('pricing.compare.export', 'Download your database and source code'),
    values: { free: false, pro: true },
  },
  {
    label: t('pricing.compare.domain', 'Choose your app’s web address'),
    values: { free: false, pro: true },
  },
  {
    label: t('pricing.compare.people', 'People building in the workspace'),
    values: { free: '1', pro: countOf(t, null) },
  },
  {
    label: t('pricing.compare.members', 'Sign-in members per app'),
    values: rec((p) => countOf(t, PLANS[p].appMembers)),
  },
  {
    label: t('pricing.compare.queue', 'Priority building queue'),
    values: { free: false, pro: true },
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

const cellOf = (r: Row, p: Plan) => (p === 'business' ? r.values.business ?? r.values.pro : r.values[p])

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

const faq = (t: T): { q: string; a: string }[] => [
  {
    q: t('pricing.faq.usage.q', 'What counts as usage?'),
    a: t(
      'pricing.faq.usage.a',
      'Mostly the AI. A short question costs a cent or two, building a whole app a good deal more, and a more capable model more than a fast one. Each answer shows what it cost. Your apps’ own traffic and stored data count only past what the plan includes.',
    ),
  },
  {
    q: t('pricing.faq.limit.q', 'What happens when the included usage is gone?'),
    a: t(
      'pricing.faq.limit.a',
      'On Pro you carry on and pay for what you use, up to a limit: {limit} a month to begin with. You can lower it or turn it off in Settings, and raise it after your first renewal or payment for usage. At the limit building stops until the next month. Published apps may use up to {reserve} more, so your team is not cut off. On Free building waits for the next month and nothing is ever billed. Your data stays where it is either way.',
    )
      .replace('{limit}', usd(OVERAGE_DEFAULT_LIMIT))
      .replace('{reserve}', usd(OVERAGE_APP_RESERVE)),
  },
  {
    q: t('pricing.faq.invoice.q', 'When is extra usage billed?'),
    a: t(
      'pricing.faq.invoice.a',
      'After the month it was used in. On a monthly plan it is a line on your next renewal. On a yearly plan it is charged to the same card once it comes to {min}; less than that waits for a later month.',
    ).replace('{min}', usd(OVERAGE_MIN_INVOICE)),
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
      'No. Pro is one price for a workspace. Invite as many people as you like to build in it, and let as many as you like sign in to your apps; they share the workspace’s usage. Free is for one person building, with {n} sign-ins per app.',
    ).replace('{n}', String(PLANS.free.appMembers)),
  },
  {
    q: t('pricing.faq.workspaces.q', 'What if I work with several teams or clients?'),
    a: t(
      'pricing.faq.workspaces.a',
      'Give each one a workspace. It has its own projects, members, limit and bill, so nobody pays for anybody else, and you switch between them with one account.',
    ),
  },
  {
    q: t('pricing.faq.opensource.q', 'Is Lovbase open source?'),
    a: t(
      'pricing.faq.opensource.a',
      'Yes. The code that runs Lovbase is on GitHub under the {license} license. You can read how your data is handled, change the code, and send us fixes.',
    ).replace('{license}', LICENSE_NAME),
  },
  {
    q: t('pricing.faq.selfhost.q', 'Can I host Lovbase myself?'),
    a: t(
      'pricing.faq.selfhost.a',
      'The license allows it, but we do not support it at the moment: there is no setup guide and we cannot help you run it. What we offer is the hosted service, where we look after the apps, the databases and the updates.',
    ),
  },
  {
    q: t('pricing.faq.byok.q', 'Can I use my own model key?'),
    a: t(
      'pricing.faq.byok.a',
      'Yes, on Pro. Add any OpenAI-compatible endpoint and key in Settings; the key is stored encrypted, and your provider bills you for the AI instead of us. The time it takes to build and run your app still counts as a little usage.',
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
              'Free to start. Pro is one price for a workspace, however many people build in it, with {n} of usage and as many projects and apps as you like. Past that you pay for what you use, up to a limit you set.',
            ).replace('{n}', usd(PLANS.pro.credits))}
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

      {/* ── What usage is and what it costs ── */}
      <section className="py-16 border-t border-edge">
        <Container>
          <SectionHead
            eyebrow={t('pricing.usage.eyebrow', 'Usage')}
            title={t('pricing.usage.title', '{n} included, then pay for what you use').replace('{n}', usd(PLANS.pro.credits))}
            sub={t(
              'pricing.usage.sub',
              'You decide how far it goes. The limit starts at {limit} a month. You can lower it or turn it off at any time, and raise it after your first renewal.',
            ).replace('{limit}', usd(OVERAGE_DEFAULT_LIMIT))}
            className="mx-auto text-center max-w-2xl [&>p]:mx-auto"
          />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mt-10">
            <UsageCard
              title={t('pricing.usage.turn.title', 'Asking for a change')}
              body={t('pricing.usage.turn.body', 'By how much work the AI does and which model does it. Small changes cost a few cents, and each answer shows what it cost.')}
            />
            <UsageCard
              title={t('pricing.usage.build.title', 'Building an app')}
              body={t('pricing.usage.build.body', 'The largest job, because it writes and runs the whole app. New accounts get {n} extra for their first one.')
                .replace('{n}', usd(FREE_WELCOME_CREDITS))}
            />
            <UsageCard
              title={t('pricing.usage.run.title', 'Using what you already built')}
              body={t('pricing.usage.run.body', 'Your team opening the app and entering data is covered by the traffic in your plan. On Pro, a very busy month costs a little more instead of stopping.')}
            />
          </div>
          <div className="mt-10 overflow-x-auto rounded-2xl border border-edge bg-panel">
            <table className="w-full min-w-[32rem] text-left border-collapse">
              <caption className="text-left px-5 pt-5 pb-3 text-[14px] font-medium">{t('pricing.rates.title', 'What your apps cost past Pro’s allowance')}</caption>
              <thead>
                <tr className="border-y border-edge text-[12.5px] text-fg-dim">
                  <th className="font-normal px-5 py-3">{t('pricing.rates.what', 'What')}</th>
                  <th className="font-normal px-5 py-3">{t('pricing.rates.included', 'Included each month')}</th>
                  <th className="font-normal px-5 py-3">{t('pricing.rates.past', 'Past that')}</th>
                </tr>
              </thead>
              <tbody className="text-[13.5px] text-fg-mid tabular-nums">
                {usageRates(t).map((r) => (
                  <tr key={r.what} className="border-b border-edge last:border-b-0">
                    <th scope="row" className="font-normal px-5 py-3.5">{r.what}</th>
                    <td className="px-5 py-3.5">{r.included}</td>
                    <td className="px-5 py-3.5">{r.past}</td>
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
            <table className="w-full min-w-[34rem] text-left border-collapse">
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
                        {typeof cellOf(r, p) === 'boolean' ? (
                          cellOf(r, p) ? (
                            <Check className="size-4 text-fg" strokeWidth={2.5} />
                          ) : (
                            <Minus className="size-4 text-fg-dim/60" />
                          )
                        ) : (
                          <span className="text-[13.5px] text-fg-mid">{cellOf(r, p) as string}</span>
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
                <br />
                <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="text-fg-mid hover:text-fg underline underline-offset-4 decoration-edge-strong">
                  {t('pricing.faq.more.license', 'Read the license.')}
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
            {t('pricing.cta.sub', 'You start with {n} of usage, no card needed. Get one thing your team needs working, then decide.').replace(
              '{n}',
              usd(PLANS.free.credits + FREE_WELCOME_CREDITS),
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

/** Pro's allowance and the price past it, both from the tables the meter charges by. */
function usageRates(t: T) {
  const { dataApi, storageMb } = PLANS.pro, price = (n: number) => `$${n.toFixed(2)}`
  return [
    {
      what: t('pricing.rates.requests', 'App requests'), included: fmtCount(dataApi.requests),
      past: t('pricing.rates.perM', '{price} per million').replace('{price}', price(USAGE_PRICES.requestsPerM)),
    },
    {
      what: t('pricing.rates.written', 'Rows written'), included: fmtCount(dataApi.rowsWritten),
      past: t('pricing.rates.perM', '{price} per million').replace('{price}', price(USAGE_PRICES.rowsWrittenPerM)),
    },
    {
      what: t('pricing.rates.read', 'Rows read'), included: fmtCount(dataApi.rowsRead),
      past: t('pricing.rates.perB', '{price} per billion').replace('{price}', price(USAGE_PRICES.rowsReadPerB)),
    },
    {
      what: t('pricing.rates.storage', 'Stored data'), included: fmtStorage(storageMb),
      past: t('pricing.rates.perGb', '{price} per GB a month').replace('{price}', price(USAGE_PRICES.storageGbMonth)),
    },
  ]
}

function UsageCard({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-2xl border border-edge bg-panel p-6">
      <h3 className="text-[14.5px] font-medium">{title}</h3>
      <p className="text-[13px] leading-relaxed text-fg-dim mt-1.5">{body}</p>
    </div>
  )
}
