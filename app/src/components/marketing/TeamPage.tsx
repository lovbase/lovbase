import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowRight } from 'lucide-react'
import { PLANS } from '@lovbase/core/plans'
import { FOCUS_TEAM, teamKinds, type TeamId, type TeamKind } from '@lovbase/core/teams'
import { templateById } from '@lovbase/core/templates'
import { useI18n } from '../../lib/i18n'
import { saveLandingDraft } from '../../lib/landing-draft'
import { track } from '../../lib/posthog'
import { Container, MarketingFooter, MarketingHeader } from './MarketingChrome'

/** `/for/<id>`: Lovbase for one kind of team. Server-rendered from core/src/teams.ts. */
export function TeamPage({ kind, signedIn }: { kind: TeamKind; signedIn: boolean }) {
  const { locale, t } = useI18n()
  const navigate = useNavigate()

  /** The prompt and the kind of team travel through sign-up and are waiting on the home page. */
  function build(prompt: string, starter?: string) {
    saveLandingDraft(prompt, kind.id as TeamId)
    if (starter) track('starter_picked', { kind: kind.id, starter, from: 'team_page' })
    void navigate({ to: signedIn ? '/home' : '/signup' })
  }

  return (
    <div className="mk min-h-screen bg-panel text-fg antialiased">
      <MarketingHeader signedIn={signedIn} />
      <main>
        <Container className="pt-20 sm:pt-28 pb-20 sm:pb-24">
          <p className="text-[13px] text-fg-dim">{kind.name[locale]}</p>
          <h1 className="font-serif text-[40px] sm:text-[60px] leading-[1.1] mt-4 max-w-4xl text-balance">{kind.headline[locale]}</h1>
          <p className="text-[17px] sm:text-[19px] leading-[1.65] text-fg-mid mt-6 max-w-[42rem]">{kind.summary[locale]}</p>
          <button type="button" onClick={() => build('')}
            className="inline-flex items-center gap-2 mt-9 h-12 px-6 rounded-full bg-fg text-panel text-[15px] font-medium hover:opacity-85 transition-opacity cursor-pointer">
            {signedIn ? t('nav.workspace', 'Open workspace') : t('cta.startFree', 'Start free')} <ArrowRight className="size-4" />
          </button>
        </Container>

        <section className="border-t border-edge">
          <Container className="py-20 sm:py-24">
            <h2 className="font-serif text-[30px] sm:text-[38px] leading-[1.15]">{t('team.page.starters', 'Start with one of these')}</h2>
            <p className="text-[16px] leading-[1.7] text-fg-mid mt-3">{t('team.page.startersSub', 'Pick one and change the words to match your team before you send it.')}</p>
            <ul className="grid md:grid-cols-3 gap-4 mt-10">
              {kind.starters.map((s) => (
                <li key={s.title.en}>
                  <button type="button" onClick={() => build(s.prompt[locale], s.title.en)}
                    className="group h-full w-full text-left rounded-2xl border border-edge bg-panel p-6 hover:border-edge-strong transition-colors cursor-pointer flex flex-col items-start focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-4">
                    <h3 className="text-[17px] font-medium">{s.title[locale]}</h3>
                    <p className="text-[14.5px] leading-[1.7] text-fg-mid mt-2 flex-1">{s.prompt[locale]}</p>
                    <span className="inline-flex items-center gap-1.5 mt-5 text-[14px] font-medium">{t('team.page.build', 'Build this')} <ArrowRight className="size-3.5 group-hover:translate-x-0.5 transition-transform" /></span>
                  </button>
                </li>
              ))}
            </ul>
          </Container>
        </section>

        <section className="border-t border-edge">
          <Container className="py-20 sm:py-24 grid md:grid-cols-3 gap-12 md:gap-10">
            {kind.points.map((p) => (
              <div key={p.title.en}>
                <h2 className="text-[19px] font-medium">{p.title[locale]}</h2>
                <p className="text-[15.5px] leading-[1.75] text-fg-mid mt-2.5">{p.body[locale]}</p>
              </div>
            ))}
          </Container>
        </section>

        <section className="border-t border-edge bg-panel-2/60">
          <Container className="py-20 sm:py-24">
            <h2 className="font-serif text-[30px] sm:text-[38px] leading-[1.15]">{t('team.page.templates', 'Or open a working app')}</h2>
            <ul className="grid sm:grid-cols-2 lg:grid-cols-4 gap-6 mt-10">
              {kind.templates.map((id) => templateById(id)).filter((x) => !!x).map((template) => (
                <li key={template.id}>
                  <Link to="/templates/$templateId" params={{ templateId: template.id }} className="group block rounded-2xl focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-4">
                    <div className="overflow-hidden rounded-2xl border border-edge bg-panel aspect-[1.65]">
                      <img src={template.cover} alt={template.name[locale]} loading="lazy" className="w-full h-full object-cover object-top" />
                    </div>
                    <h3 className="text-[15.5px] font-medium mt-3 group-hover:text-accent transition-colors">{template.name[locale]}</h3>
                    <p className="text-[13.5px] leading-[1.6] text-fg-mid mt-1">{template.description[locale]}</p>
                  </Link>
                </li>
              ))}
            </ul>
          </Container>
        </section>

        <section className="border-t border-edge">
          <Container className="py-20 sm:py-24">
            <h2 className="font-serif text-[30px] sm:text-[38px] leading-[1.15] max-w-2xl text-balance">
              {t('team.page.price', 'Free to start. ${price} a month for the whole team.').replace('{price}', String(PLANS.pro.price))}
            </h2>
            <Link to="/pricing" className="inline-flex items-center gap-1.5 mt-5 text-[15px] text-fg-mid hover:text-fg transition-colors">
              {t('landing.pricing.more', 'See the full comparison and FAQ')} <ArrowRight className="size-3.5" />
            </Link>
            {/* The startup page speaks to startups only; the older pages still link to it and each other. */}
            {kind.id !== FOCUS_TEAM.id && <nav className="mt-14 flex flex-wrap items-center gap-x-5 gap-y-2 text-[14px]" aria-label={t('team.page.others', 'Other teams')}>
              <span className="text-fg-dim">{t('team.page.others', 'Other teams')}</span>
              {teamKinds.filter((k) => k.id !== kind.id).map((k) => (
                <Link key={k.id} to="/for/$teamId" params={{ teamId: k.id }} className="text-fg-mid hover:text-fg transition-colors">{k.name[locale]}</Link>
              ))}
            </nav>}
          </Container>
        </section>
      </main>
      <MarketingFooter />
    </div>
  )
}
