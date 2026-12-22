import { Check } from 'lucide-react'
import { useT } from '../../lib/i18n'

/**
 * A static, hand-built mock of the product: you say what you need, Lovbase says what it set up, an
 * app opens on it. In the words of the person using it: records and fields, no schema or SQL.
 */
type T = ReturnType<typeof useT>

const records = (t: T) => [
  { name: t('hero.rec.customers', 'Customers'), fields: [t('hero.rec.name', 'Name'), t('hero.rec.plan', 'Plan'), t('hero.rec.owner', 'Owner')] },
  { name: t('hero.rec.contacts', 'Contacts'), fields: [t('hero.rec.customer', 'Customer'), t('hero.rec.email', 'Email')] },
  { name: t('hero.rec.followups', 'Follow-ups'), fields: [t('hero.rec.customer', 'Customer'), t('hero.rec.note', 'Note'), t('hero.rec.due', 'Due date')] },
]

const rows = (t: T) => [
  [t('hero.row1.name', 'Northwind Labs'), t('hero.row1.city', 'London'), t('hero.status.open', 'Following up')],
  [t('hero.row2.name', 'Harbor Trading'), t('hero.row2.city', 'Singapore'), t('hero.status.won', 'Closed')],
  [t('hero.row3.name', 'Juniper Foods'), t('hero.row3.city', 'Austin'), t('hero.status.todo', 'To contact')],
  [t('hero.row4.name', 'Studio Lumen'), t('hero.row4.city', 'Berlin'), t('hero.status.open', 'Following up')],
]

export function HeroVisual() {
  const t = useT()
  const ROWS = rows(t)
  const RECORDS = records(t)

  return (
    <div className="rounded-2xl border border-edge bg-panel overflow-hidden
                    shadow-[0_1px_2px_rgba(0,0,0,.04),0_24px_60px_-30px_rgba(0,0,0,.25)]
                    dark:shadow-[0_24px_60px_-30px_rgba(0,0,0,.8)]">
      <div className="h-9 flex items-center gap-2 px-3.5 border-b border-edge bg-panel-2">
        <span className="flex gap-1.5">
          <i className="size-2 rounded-full bg-edge-strong" />
          <i className="size-2 rounded-full bg-edge-strong" />
          <i className="size-2 rounded-full bg-edge-strong" />
        </span>
        <span className="mx-auto font-mono text-[11px] text-fg-dim">lovbase / {t('hero.appName', 'customer crm')}</span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-edge">
        <Pane label={t('hero.pane.chat', 'Chat')}>
          <div className="rounded-xl rounded-br-sm bg-panel-2 border border-edge px-3 py-2.5 text-[12.5px] leading-relaxed text-fg">
            {t('hero.chat.prompt', 'Track our customers, contacts and follow-ups, with an owner for each')}
          </div>
          <p className="mt-3 text-[12.5px] leading-relaxed text-fg-mid">
            {t('hero.chat.reply', 'Done. Contacts and follow-ups are linked to each customer.')}
          </p>
          <ul className="mt-3 space-y-1.5 text-[12px] text-fg-mid">
            {RECORDS.map((r) => (
              <li key={r.name} className="flex items-center gap-2"><Check className="size-3.5 text-ok" strokeWidth={2} aria-hidden /> {r.name}</li>
            ))}
          </ul>
          <p className="mt-3 text-[11.5px] text-fg-dim">{t('hero.chat.noDrop', 'Any change can be undone from the chat.')}</p>
        </Pane>

        <Pane label={t('hero.pane.data', 'Your records')}>
          <div className="space-y-2">
            {RECORDS.map((r) => (
              <div key={r.name} className="rounded-lg border border-edge bg-panel-2/60 px-3 py-2.5">
                <p className="text-[12px] font-medium text-fg">{r.name}</p>
                <p className="text-[11.5px] text-fg-dim mt-0.5">{r.fields.join(' · ')}</p>
              </div>
            ))}
          </div>
        </Pane>

        <Pane label={t('hero.pane.ui', 'Your app')} className="hidden md:block">
          <div className="rounded-lg border border-edge overflow-hidden">
            <div className="px-2.5 py-1.5 border-b border-edge bg-panel-2 flex items-center justify-between">
              <span className="text-[11.5px] text-fg">{t('hero.ui.customers', 'Customers')}</span>
              <span className="text-[10.5px] text-fg-dim border border-edge rounded-md px-1.5 py-0.5">{t('hero.ui.new', 'New')}</span>
            </div>
            <table className="w-full text-left">
              <thead>
                <tr className="text-[10.5px] text-fg-dim">
                  {[t('hero.ui.col.name', 'Name'), t('hero.ui.col.city', 'City'), t('hero.ui.col.status', 'Status')].map((h) => (
                    <th key={h} className="font-normal px-2.5 py-1.5 border-b border-edge">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROWS.map((r) => (
                  <tr key={r[0]} className="text-[11px] text-fg-mid">
                    {r.map((c, i) => (
                      <td key={i} className="px-2.5 py-[7px] border-b border-edge last:border-b-0 truncate">{c}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3 rounded-lg border border-edge bg-panel-2/60 px-2.5 py-2">
            <p className="text-[11px] text-fg-mid">{t('hero.ui.members', 'Only people you invite can sign in.')}</p>
          </div>
        </Pane>
      </div>
    </div>
  )
}

function Pane({ label, className = '', children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={`p-4 sm:p-5 min-w-0 ${className}`}>
      <p className="eyebrow uppercase tracking-[.14em] mb-3">{label}</p>
      {children}
    </div>
  )
}
