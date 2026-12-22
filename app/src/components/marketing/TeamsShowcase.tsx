import { Link } from '@tanstack/react-router'
import { ArrowRight } from 'lucide-react'
import { teamKinds } from '@lovbase/core/teams'
import { useI18n } from '../../lib/i18n'
import { Container } from './MarketingChrome'

/** One row per kind of team, each linking to its own page, with the first apps such a team builds. */
export function TeamsShowcase() {
  const { locale, t } = useI18n()
  return (
    <section id="teams" className="scroll-mt-20 border-t border-edge">
      <Container className="py-24 sm:py-28">
        <h2 className="font-serif text-[32px] sm:text-[40px] leading-[1.15] max-w-2xl text-balance">
          {t('mk.teams.title', 'What does your team need first?')}
        </h2>
        <ul className="mt-12 border-t border-edge">
          {teamKinds.map((kind) => (
            <li key={kind.id} className="border-b border-edge">
              <Link to="/for/$teamId" params={{ teamId: kind.id }}
                className="group grid md:grid-cols-[1fr_1.6fr_auto] gap-x-8 gap-y-1.5 items-baseline py-6 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-4">
                <h3 className="text-[19px] font-medium group-hover:text-accent transition-colors">{kind.name[locale]}</h3>
                <p className="text-[15.5px] leading-[1.65] text-fg-mid">{kind.starters.map((s) => s.title[locale]).join(' · ')}</p>
                <ArrowRight className="max-md:hidden size-4 self-center text-fg-dim group-hover:text-fg group-hover:translate-x-0.5 transition" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      </Container>
    </section>
  )
}
