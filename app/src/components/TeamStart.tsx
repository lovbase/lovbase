import { FileSpreadsheet } from 'lucide-react'
import { startersFor, type TeamId } from '@lovbase/core/teams'
import { useI18n } from '../lib/i18n'
import { track } from '../lib/posthog'

const fill = (text: string) => window.dispatchEvent(new CustomEvent('lovbase:replace', { detail: { text } }))

/**
 * Under the home composer: what a startup usually builds first, or the starters for the kind of team
 * the account chose in settings. Every suggestion fills the composer rather than sending it, so there
 * is always a chance to change the words.
 */
export function TeamStart({ kind }: { kind: TeamId | null }) {
  const { locale, t } = useI18n()
  const card = 'flex flex-col items-start justify-start text-left rounded-xl border border-edge bg-panel px-4 py-3 hover:border-edge-strong hover:bg-panel-2 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
  return (
    <section className="w-full max-w-[42rem] mt-6" aria-labelledby="team-starters-title">
      <h2 id="team-starters-title" className="text-[13px] text-fg-dim">{t('team.startersFor', 'Good first apps')}</h2>
      <div className="grid sm:grid-cols-2 gap-2 mt-2">
        {startersFor(kind).map((s) => (
          <button key={s.title.en} type="button" className={card}
            onClick={() => { track('starter_picked', { kind, starter: s.title.en, from: 'home' }); fill(s.prompt[locale]) }}>
            <span className="block text-[13.5px] font-medium text-fg">{s.title[locale]}</span>
            <span className="text-[12.5px] leading-5 text-fg-dim mt-0.5 line-clamp-2">{s.prompt[locale]}</span>
          </button>
        ))}
        <button type="button" className={card}
          onClick={() => {
            track('starter_picked', { kind, starter: 'spreadsheet', from: 'home' })
            fill(t('team.sheet.prompt', 'Turn this spreadsheet into an app my team can use.'))
            window.dispatchEvent(new CustomEvent('lovbase:attach'))
          }}>
          <span className="flex items-center gap-1.5 text-[13.5px] font-medium text-fg"><FileSpreadsheet className="size-4" strokeWidth={1.75} aria-hidden /> {t('team.sheet.title', 'Bring a spreadsheet')}</span>
          <span className="block text-[12.5px] leading-5 text-fg-dim mt-0.5">{t('team.sheet.hint', 'Upload a CSV. Your rows come with you.')}</span>
        </button>
      </div>
    </section>
  )
}
