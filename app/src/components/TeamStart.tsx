import { FileSpreadsheet } from 'lucide-react'
import { OTHER_TEAM, startersFor, teamKindById, teamKinds, type TeamId } from '@lovbase/core/teams'
import { Button } from '@/components/ui/button'
import { useI18n } from '../lib/i18n'
import { track } from '../lib/posthog'

const fill = (text: string) => window.dispatchEvent(new CustomEvent('lovbase:replace', { detail: { text } }))

/**
 * Under the home composer: what a team like theirs usually builds first. Until they have said what
 * they do, it asks, once and with one click. Every suggestion fills the composer rather than sending
 * it, so there is always a chance to change the words.
 */
export function TeamStart({ kind, onKind }: { kind: TeamId | null; onKind: (kind: TeamId | null) => void }) {
  const { locale, t } = useI18n()
  if (!kind) {
    return (
      <section className="w-full max-w-[42rem] mt-8 text-center" aria-labelledby="team-kind-title">
        <h2 id="team-kind-title" className="text-[13.5px] text-fg-mid">{t('team.ask', 'What kind of team are you? We will suggest where to start.')}</h2>
        <div className="mt-3 flex flex-wrap justify-center gap-2">
          {[...teamKinds.map((k) => ({ id: k.id as TeamId, name: k.name[locale] })), { id: OTHER_TEAM as TeamId, name: t('team.other', 'Something else') }].map((k) => (
            <Button key={k.id} variant="outline" className="rounded-full px-3.5" onClick={() => { track('team_kind_picked', { kind: k.id }); onKind(k.id) }}>{k.name}</Button>
          ))}
        </div>
      </section>
    )
  }
  const card = 'flex flex-col items-start justify-start text-left rounded-xl border border-edge bg-panel px-4 py-3 hover:border-edge-strong hover:bg-panel-2 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
  return (
    <section className="w-full max-w-[42rem] mt-6" aria-labelledby="team-starters-title">
      <div className="flex items-center justify-between gap-3">
        <h2 id="team-starters-title" className="text-[13px] text-fg-dim">
          {t('team.startersFor', 'Good first apps')}{teamKindById(kind) ? ` · ${teamKindById(kind)!.name[locale]}` : ''}
        </h2>
        <Button variant="ghost" size="sm" className="text-fg-dim" onClick={() => onKind(null)}>{t('team.change', 'Change')}</Button>
      </div>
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
