import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { ArrowRight, Check, Cloud, Database, FileSpreadsheet, TriangleAlert, Undo2, Users } from 'lucide-react'
import { usd } from '@lovbase/core/billing'
import { BUILD_SERVICE } from '@lovbase/core/build-requests'
import { PLANS } from '@lovbase/core/plans'
import { LICENSE_NAME, LICENSE_URL } from '../../lib/github'
import { useT } from '../../lib/i18n'
import { HeroVisual } from './HeroVisual'
import { HeroPrompt } from './HeroPrompt'
import { TemplatesShowcase } from './TemplatesShowcase'
import { BillingToggle, PlanCards, type Billing } from './PricingCards'
import { GitHubLink } from '../GitHubLink'
import { TeamsShowcase } from './TeamsShowcase'
import { Container, MarketingFooter, MarketingHeader } from './MarketingChrome'

/**
 * Who it is for: startups of one to ten people, in any industry, that run on spreadsheets while the way
 * they work is still changing. One idea per screen, said plainly: what it is, what a startup builds first,
 * how the spreadsheet becomes a system, why changing it is safe, why it suits a startup, that the
 * code is open, then templates, price and a last nudge. Architecture words stay out of the copy, and so does how the
 * price is made up: the numbers speak for themselves.
 */
export function Landing() {
  const [billing, setBilling] = useState<Billing>('monthly')
  const t = useT()

  return (
    <div className="mk min-h-screen bg-panel text-fg antialiased">
      <MarketingHeader />

      {/* ── Hero ── */}
      <section className="relative overflow-hidden">
        <Container className="pt-20 sm:pt-28 pb-16 sm:pb-20 text-center">
          <p className="text-[13px] text-fg-dim">
            {t('mk.hero.kicker', 'Open source, for startups')}
          </p>
          <h1 className="font-serif text-[44px] sm:text-[72px] leading-[1.08] whitespace-pre-line mt-5 max-w-4xl mx-auto">
            {t('mk.hero.title', 'Your startup changes.\nYour tools keep up.')}
          </h1>
          <p className="text-[17px] sm:text-[19px] leading-[1.65] text-fg-mid mt-7 max-w-[42rem] mx-auto text-balance">
            {t('mk.hero.sub', 'Keep your first customers, their feedback and your investors in one place. Say what you need or bring your spreadsheet, and Lovbase builds the app. When the way you work changes, your data stays.')}
          </p>
          <div className="mt-10">
            <HeroPrompt />
          </div>
        </Container>
        <Container className="pb-24 sm:pb-28">
          <div className="max-w-5xl mx-auto">
            <HeroVisual />
          </div>
        </Container>
      </section>

      {/* ── What a startup builds first ── */}
      <TeamsShowcase />

      {/* ── From the spreadsheet they already have ── */}
      <FromSheet />

      {/* ── The one difference ── */}
      <section id="features" className="scroll-mt-20 border-t border-edge">
        <Container className="py-24 sm:py-32 grid lg:grid-cols-[1fr_1.05fr] gap-14 lg:gap-20 items-center">
          <div>
            <h2 className="font-serif text-[36px] sm:text-[48px] leading-[1.15] whitespace-pre-line">
              {t('mk.change.title', 'Change your mind.\nKeep every row.')}
            </h2>
            <p className="text-[17px] leading-[1.75] text-fg-mid mt-6 max-w-[30rem]">
              {t('mk.change.body', 'Most AI builders rebuild the tables whenever the requirements change, and what you already entered goes with them. In Lovbase a rename stays a rename and a new field is just added. If a change does delete something, Lovbase says so, and you can undo it from the chat.')}
            </p>
          </div>
          <ChangeCard />
        </Container>
      </section>

      {/* ── Made for a team's everyday work ── */}
      <section className="border-t border-edge">
        <Container className="py-24 sm:py-28">
          <h2 className="font-serif text-[32px] sm:text-[40px] leading-[1.15] max-w-2xl text-balance">
            {t('mk.own.title', 'Built for a team of five, not five hundred')}
          </h2>
          <div className="grid md:grid-cols-3 gap-12 md:gap-10 mt-14">
            <Point icon={<Undo2 />} title={t('mk.own.undo.title', 'Every change can be taken back')}
              body={t('mk.own.undo.body', 'Before every change to the structure, Lovbase saves a restore point. If a change turns out wrong, undo it from the chat and the data goes back to that moment.')} />
            <Point icon={<Users />} title={t('mk.own.seats.title', 'No per-seat pricing')}
              body={t('mk.own.seats.body', 'Hire someone, bring in a freelancer, give a partner access. The price does not go up with the number of people who sign in.')} />
            <Point icon={<Cloud />} title={t('mk.own.db.title', 'Nothing to run yourself')}
              body={t('mk.own.db.body', 'Lovbase hosts the app, the database and the updates. No servers, no DevOps. On paid plans you can download your data and source code whenever you want.')} />
          </div>
        </Container>
      </section>

      {/* ── The code is open ── */}
      <section id="open-source" className="scroll-mt-20 border-t border-edge">
        <Container className="py-24 sm:py-28 grid lg:grid-cols-[1fr_1.05fr] gap-6 lg:gap-20 items-start">
          <h2 className="font-serif text-[32px] sm:text-[40px] leading-[1.15] text-balance">
            {t('mk.open.title', 'Open source, for anyone to read')}
          </h2>
          <div>
            <p className="text-[17px] leading-[1.75] text-fg-mid">
              {t('mk.open.body', 'The code that runs Lovbase is public under the {license} license. Read how your data is handled, follow every change we make, report a problem or send a fix.').replace('{license}', LICENSE_NAME)}
            </p>
            <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-3 text-[14px]">
              <GitHubLink from="landing_open_source" />
              <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-fg-mid hover:text-fg transition-colors">
                {t('mk.open.license', 'Read the license')} <ArrowRight className="size-3.5" />
              </a>
            </div>
          </div>
        </Container>
      </section>

      {/* ── Templates ── */}
      <TemplatesShowcase />

      {/* ── Pricing ── */}
      <section className="border-t border-edge">
        <Container className="py-24 sm:py-28">
          <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-6">
            <div className="max-w-xl">
              <h2 className="font-serif text-[32px] sm:text-[40px] leading-[1.15]">{t('mk.pricing.title', 'A small bill for a young company')}</h2>
              <p className="text-[16px] leading-[1.7] text-fg-mid mt-4">
                {t('mk.pricing.sub', 'Start free. Pro is ${price} a month for the whole team with {n} of usage included. Past that you pay for what you use, up to a limit you set.')
                  .replace('{price}', String(PLANS.pro.price)).replace('{n}', usd(PLANS.pro.credits))}
              </p>
            </div>
            <BillingToggle value={billing} onChange={setBilling} />
          </div>
          <div className="mt-12">
            <PlanCards billing={billing} compact />
          </div>
          <Link to="/pricing" className="inline-flex items-center gap-1.5 mt-8 text-[14px] text-fg-mid hover:text-fg transition-colors">
            {t('landing.pricing.more', 'See the full comparison and FAQ')} <ArrowRight className="size-3.5" />
          </Link>
        </Container>
      </section>

      {/* ── Last nudge ── */}
      <section className="border-t border-edge">
        <Container className="py-28 sm:py-36 text-center">
          <h2 className="font-serif text-[38px] sm:text-[56px] leading-[1.12] whitespace-pre-line max-w-3xl mx-auto">
            {t('mk.cta.title', 'Bring one spreadsheet.\nSee whether your team keeps using it.')}
          </h2>
          <p className="text-[17px] text-fg-mid mt-6 max-w-lg mx-auto text-balance">
            {t('mk.cta.sub', 'Sign up and start in a minute, no credit card needed. When the team grows, there is still no per-seat fee.')}
          </p>
          <Link to="/signup"
            className="inline-flex items-center gap-2 mt-10 h-12 px-6 rounded-full bg-fg text-panel text-[15px] font-medium hover:opacity-85 transition-opacity">
            {t('cta.startFree', 'Start free')} <ArrowRight className="size-4" />
          </Link>
          <div className="mt-6"><GitHubLink from="landing_cta" className="text-[14px]" /></div>
        </Container>
      </section>

      <MarketingFooter />
    </div>
  )
}

function Point({ icon, title, body }: { icon: React.ReactNode; title: string; body: string }) {
  return (
    <div>
      <span className="block text-fg [&_svg]:size-6 [&_svg]:stroke-[1.5]">{icon}</span>
      <h3 className="text-[18px] font-medium mt-5">{title}</h3>
      <p className="text-[15.5px] leading-[1.75] text-fg-mid mt-2.5">{body}</p>
    </div>
  )
}

/** Three steps from the spreadsheet a team already keeps to an app they work in. */
function FromSheet() {
  const t = useT()
  const steps = [
    {
      icon: <FileSpreadsheet />,
      title: t('mk.sheet.bring.title', 'Bring the spreadsheet you have'),
      body: t('mk.sheet.bring.body', 'Upload a CSV (Excel and Google Sheets can both save one). Lovbase works out what each column holds, imports every row, and checks that the count matches.'),
    },
    {
      icon: <Database />,
      title: t('mk.sheet.app.title', 'Get an app around it'),
      body: t('mk.sheet.app.body', 'Forms to enter things, lists to find them, the views your work needs, all on the real data, not a copy of it.'),
    },
    {
      icon: <Check />,
      title: t('mk.sheet.grow.title', 'Keep shaping it as you work'),
      body: t('mk.sheet.grow.body', 'Ask for a new field, a new status or a new table in a sentence. What is already there stays.'),
    },
  ]
  return (
    <section className="border-t border-edge">
      <Container className="py-24 sm:py-28">
        <h2 className="font-serif text-[32px] sm:text-[40px] leading-[1.15] max-w-2xl text-balance">
          {t('mk.sheet.title', 'When the spreadsheet stops being enough')}
        </h2>
        <p className="text-[16px] leading-[1.7] text-fg-mid mt-4 max-w-xl">
          {t('mk.sheet.sub', 'A sheet is fine until nobody is sure who follows up with whom. Turn it into an app with owners, statuses and next steps. Your rows come with you.')}
        </p>
        <ol className="grid md:grid-cols-3 gap-12 md:gap-10 mt-14">
          {steps.map((s, i) => (
            <li key={s.title}>
              <span className="flex items-center gap-3 text-fg [&_svg]:size-6 [&_svg]:stroke-[1.5]">
                {s.icon}
                <span className="font-mono text-[12px] text-fg-dim">0{i + 1}</span>
              </span>
              <h3 className="text-[18px] font-medium mt-5">{s.title}</h3>
              <p className="text-[15.5px] leading-[1.75] text-fg-mid mt-2.5">{s.body}</p>
            </li>
          ))}
        </ol>
        <Link to="/built-for-you" className="inline-flex items-center gap-1.5 mt-12 text-[15px] font-medium hover:text-accent transition-colors">
          {t('mk.sheet.forYou', 'No time to do it yourself? We build it for you, ${price} once').replace('{price}', String(BUILD_SERVICE.price))} <ArrowRight className="size-4" />
        </Link>
      </Container>
    </section>
  )
}

/** What a change request looks like from the user's side: all three applied, the lossy one undoable. */
function ChangeCard() {
  const t = useT()
  return (
    <div className="rounded-[22px] border border-edge bg-panel shadow-[0_1px_2px_rgba(30,25,15,.04),0_24px_48px_-24px_rgba(30,25,15,.18)] p-6 sm:p-8">
      <div className="flex justify-end">
        <p className="max-w-[85%] rounded-2xl bg-panel-2 px-4 py-2.5 text-[15px] leading-6">
          {t('mk.change.ask', 'Rename "Clients" to "Customers", add a membership tier, and drop the fax number.')}
        </p>
      </div>
      <ul className="mt-6 space-y-4 text-[15px]">
        <li className="flex gap-3">
          <Check className="size-5 shrink-0 mt-0.5 text-ok" strokeWidth={2} />
          <div>
            <p>{t('mk.change.rename', 'Renamed Clients → Customers')}</p>
            <p className="text-[13.5px] text-fg-dim mt-0.5">{t('mk.change.renameKept', 'All 1,284 rows kept')}</p>
          </div>
        </li>
        <li className="flex gap-3">
          <Check className="size-5 shrink-0 mt-0.5 text-ok" strokeWidth={2} />
          <div>
            <p>{t('mk.change.add', 'Added field: Membership tier')}</p>
            <p className="text-[13.5px] text-fg-dim mt-0.5">{t('mk.change.addOptions', 'Standard · Silver · Gold')}</p>
          </div>
        </li>
        <li className="flex gap-3">
          <TriangleAlert className="size-5 shrink-0 mt-0.5 text-warn" strokeWidth={2} />
          <div className="flex-1">
            <p>{t('mk.change.drop', 'Deleted field: Fax number')}</p>
            <p className="text-[13.5px] text-fg-dim mt-0.5">{t('mk.change.dropWait', 'The numbers in it were deleted too')}</p>
            <div className="flex gap-2 mt-3">
              <span className="h-8 px-3.5 inline-flex items-center gap-1.5 rounded-full border border-edge text-[13px] text-fg-mid"><Undo2 className="size-3.5" /> {t('mk.change.undo', 'Undo')}</span>
            </div>
          </div>
        </li>
      </ul>
    </div>
  )
}
