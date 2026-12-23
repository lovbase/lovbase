import { useEffect, useState, useSyncExternalStore } from 'react'
import { ArrowUp, Check, Plus } from 'lucide-react'
import { useI18n, useT, type Locale } from '../lib/i18n'
import { Spinner } from './ui/spinner'

/**
 * The half of the sign-in page that is not a form.
 *
 * A login screen has nothing to say for itself, so most of them decorate: a gradient, a mesh, an
 * orbiting blob. This one shows the product instead: a sentence types itself, the tables it implies
 * land in an app's sidebar one at a time, and that app fills with the records it would hold.
 *
 * The app window is on screen from the first frame, as an outline that gets filled in. Every part
 * has its final size before it has its content, so nothing on the page moves while it plays.
 */

type T = ReturnType<typeof useT>
type Tone = 'ok' | 'active' | 'warn' | 'idle'
type Row = { name: string; detail: string; value: string; status: string; tone: Tone }
type Scene = {
  id: string
  prompt: string
  app: string
  /** The app's own colour, on its mark only. */
  mark: string
  tables: string[]
  columns: [name: string, detail: string, value: string, status: string]
  rows: Row[]
}

const scenes = (t: T): Scene[] => {
  const status = t('auth.showcase.col.status', 'Status')
  const open = t('auth.showcase.crm.open', 'Following up')
  const inStock = t('auth.showcase.stock.in', 'In stock')
  const low = t('auth.showcase.stock.low', 'Running low')
  const arrived = t('auth.showcase.events.in', 'Checked in')
  const registered = t('auth.showcase.events.registered', 'Registered')
  return [
    {
      id: 'crm',
      prompt: t('auth.showcase.crm.prompt', 'A CRM that tracks customers, contacts and follow-ups'),
      app: t('auth.showcase.crm.app', 'Customers'),
      mark: 'bg-accent',
      tables: [
        t('auth.showcase.crm.t0', 'Customers'),
        t('auth.showcase.crm.t1', 'Contacts'),
        t('auth.showcase.crm.t2', 'Deals'),
        t('auth.showcase.crm.t3', 'Follow-ups'),
      ],
      columns: [t('auth.showcase.crm.c0', 'Customer'), t('auth.showcase.crm.c1', 'Owner'), t('auth.showcase.crm.c2', 'Deal value'), status],
      rows: [
        { name: t('auth.showcase.crm.r0', 'Northwind Labs'), detail: t('auth.showcase.crm.o0', 'Maya'), value: '$12,400', status: open, tone: 'active' },
        { name: t('auth.showcase.crm.r1', 'Harbor Trading'), detail: t('auth.showcase.crm.o1', 'Daniel'), value: '$8,600', status: t('auth.showcase.crm.won', 'Closed'), tone: 'ok' },
        { name: t('auth.showcase.crm.r2', 'Juniper Foods'), detail: t('auth.showcase.crm.o0', 'Maya'), value: '$3,200', status: t('auth.showcase.crm.todo', 'To contact'), tone: 'idle' },
        { name: t('auth.showcase.crm.r3', 'Studio Lumen'), detail: t('auth.showcase.crm.o2', 'Iris'), value: '$5,750', status: open, tone: 'active' },
        { name: t('auth.showcase.crm.r4', 'Fieldstone Co.'), detail: t('auth.showcase.crm.o1', 'Daniel'), value: '$9,900', status: t('auth.showcase.crm.won', 'Closed'), tone: 'ok' },
      ],
    },
    {
      id: 'stock',
      prompt: t('auth.showcase.stock.prompt', 'Stock ledger with movements and suppliers'),
      app: t('auth.showcase.stock.app', 'Inventory'),
      mark: 'bg-ok',
      tables: [
        t('auth.showcase.stock.t0', 'Items'),
        t('auth.showcase.stock.t1', 'Movements'),
        t('auth.showcase.stock.t2', 'Suppliers'),
      ],
      columns: [t('auth.showcase.stock.c0', 'Item'), t('auth.showcase.stock.c1', 'Supplier'), t('auth.showcase.stock.c2', 'On hand'), status],
      rows: [
        { name: t('auth.showcase.stock.r0', 'Oak shelf, 80 cm'), detail: t('auth.showcase.stock.s0', 'Alder & Sons'), value: '148', status: inStock, tone: 'ok' },
        { name: t('auth.showcase.stock.r1', 'Desk lamp, brass'), detail: t('auth.showcase.stock.s1', 'Lumen Works'), value: '12', status: low, tone: 'warn' },
        { name: t('auth.showcase.stock.r2', 'Linen cushion'), detail: t('auth.showcase.stock.s2', 'Weft Mill'), value: '236', status: inStock, tone: 'ok' },
        { name: t('auth.showcase.stock.r3', 'Stoneware mug'), detail: t('auth.showcase.stock.s3', 'Kiln Street'), value: '84', status: inStock, tone: 'ok' },
        { name: t('auth.showcase.stock.r4', 'Wall hook, set of 4'), detail: t('auth.showcase.stock.s0', 'Alder & Sons'), value: '9', status: low, tone: 'warn' },
      ],
    },
    {
      id: 'events',
      prompt: t('auth.showcase.events.prompt', 'Event sign-ups, with a check-in state'),
      app: t('auth.showcase.events.app', 'Sign-ups'),
      mark: 'bg-brand',
      // The attendees come first because theirs are the rows on show.
      tables: [
        t('auth.showcase.events.t1', 'Attendees'),
        t('auth.showcase.events.t0', 'Events'),
        t('auth.showcase.events.t2', 'Check-ins'),
      ],
      columns: [t('auth.showcase.events.c0', 'Attendee'), t('auth.showcase.events.c1', 'Event'), t('auth.showcase.events.c2', 'Seats'), status],
      rows: [
        { name: t('auth.showcase.events.r0', 'Priya Raman'), detail: t('auth.showcase.events.e0', 'Open studio'), value: '2', status: arrived, tone: 'ok' },
        { name: t('auth.showcase.events.r1', 'Tom Okafor'), detail: t('auth.showcase.events.e1', 'Print workshop'), value: '1', status: arrived, tone: 'ok' },
        { name: t('auth.showcase.events.r2', 'Lena Vogt'), detail: t('auth.showcase.events.e0', 'Open studio'), value: '3', status: registered, tone: 'idle' },
        { name: t('auth.showcase.events.r3', 'Marcus Hale'), detail: t('auth.showcase.events.e1', 'Print workshop'), value: '1', status: arrived, tone: 'ok' },
        { name: t('auth.showcase.events.r4', 'Aiko Mori'), detail: t('auth.showcase.events.e0', 'Open studio'), value: '2', status: registered, tone: 'idle' },
      ],
    },
  ]
}

const TICK = 40
/** Milliseconds per character. A Chinese character carries about what two or three Latin ones do. */
const TYPE_MS: Record<Locale, number> = { en: 40, zh: 90 }
const AFTER_TYPE = 450
const PER_TABLE = 380
const PER_ROW = 110
const HOLD = 5000

/** When each beat of a scene starts, in milliseconds from its first frame. */
function timeline(scene: Scene, locale: Locale) {
  const sent = scene.prompt.length * TYPE_MS[locale] + AFTER_TYPE
  const tables = sent + scene.tables.length * PER_TABLE
  const built = tables + scene.rows.length * PER_ROW
  return { sent, tables, built, end: built + HOLD }
}

const REDUCED = '(prefers-reduced-motion: reduce)'
const watchReduced = (onChange: () => void) => {
  const query = matchMedia(REDUCED)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}
const useReducedMotion = () => useSyncExternalStore(watchReduced, () => matchMedia(REDUCED).matches, () => false)

export function AuthShowcase() {
  const { locale, t } = useI18n()
  const all = scenes(t)
  // One clock for the whole piece; everything on screen is read off it.
  const [{ index, elapsed }, setClock] = useState({ index: 0, elapsed: 0 })
  const [held, setHeld] = useState(false)
  // Reduced motion gets the finished picture and no loop: what gets built is the point, and that
  // reads perfectly well standing still.
  const still = useReducedMotion()

  const scene = all[index]
  const count = all.length
  const { sent, tables, built, end } = timeline(scene, locale)

  useEffect(() => {
    if (still) return
    const id = setInterval(() => setClock((c) => {
      // Someone looking at a finished app keeps it. An unfinished one still finishes.
      if (held && c.elapsed >= built) return c
      const next = c.elapsed + TICK
      return next >= end ? { index: (c.index + 1) % count, elapsed: 0 } : { ...c, elapsed: next }
    }), TICK)
    return () => clearInterval(id)
  }, [still, held, built, end, count])

  const now = still ? built : elapsed

  return (
    <div className="relative h-full overflow-hidden bg-ink">
      <div className="hero-wash hero-wash--column absolute inset-0" aria-hidden />

      <div className="relative mx-auto flex h-full max-w-[44rem] flex-col justify-center px-8 py-10 xl:px-12">
        <h2 className="font-display text-[26px] xl:text-[30px] font-semibold leading-[1.2] text-balance">
          {t('auth.showcase.title', 'Describe it once, get an app that works')}
        </h2>
        <p className="mt-2.5 text-[14px] leading-relaxed text-fg-mid">
          {t('auth.showcase.sub', 'Every project has its own database, and any change can be undone.')}
        </p>

        <div onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}>
          {/* A picture of the product, not a usable one: the heading above says what it shows. */}
          <div key={`${scene.id}-${locale}`} aria-hidden className="mt-8 select-none">
            <PromptLine text={scene.prompt} typed={Math.floor(now / TYPE_MS[locale])} sent={now >= sent} built={now >= built} />
            <AppWindow scene={scene}
              tables={Math.floor((now - sent) / PER_TABLE)}
              rows={Math.floor((now - tables) / PER_ROW)}
              started={now >= sent} built={now >= built} />
          </div>

          <div className="mt-5 grid grid-cols-3 gap-3">
            {all.map((s, i) => (
              <button key={s.id} type="button" aria-pressed={i === index}
                onClick={() => setClock({ index: i, elapsed: 0 })}
                className={`cursor-pointer rounded-sm pt-1 text-left text-[12.5px] transition-colors
                            ${i === index ? 'font-medium text-fg' : 'text-fg-mid hover:text-fg'}`}>
                <span className="mb-2 block h-0.5 overflow-hidden rounded-full bg-edge-strong/70">
                  {i === index && (
                    <span className="block h-full origin-left bg-fg" style={{ transform: `scaleX(${still ? 1 : elapsed / end})` }} />
                  )}
                </span>
                {s.app}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

/** The sentence, in the composer it would be typed into. */
function PromptLine({ text, typed, sent, built }: { text: string; typed: number; sent: boolean; built: boolean }) {
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-edge bg-panel py-2.5 pl-4 pr-2.5 shadow-[0_1px_2px_rgb(0_0_0/.03)]">
      <p className="min-w-0 flex-1 truncate text-[14px] leading-6 text-fg">
        {text.slice(0, typed)}
        {!sent && <span className="lb-caret" />}
      </p>
      <span className={`grid size-7 shrink-0 place-items-center rounded-full transition-colors duration-300
                        ${built ? 'bg-ok/12 text-ok' : sent ? 'bg-panel-2 text-fg-mid' : 'bg-accent text-on-accent'}`}>
        {built ? <Check className="size-3.5" strokeWidth={2.5} /> : sent ? <Spinner className="size-3.5" /> : <ArrowUp className="size-3.5" strokeWidth={2.5} />}
      </span>
    </div>
  )
}

const TONE: Record<Tone, string> = { ok: 'bg-ok', active: 'bg-accent', warn: 'bg-warn', idle: 'bg-fg-dim' }
/** Uneven on purpose: equal bars read as a pattern rather than as text yet to come. */
const OUTLINE = ['w-24', 'w-20', 'w-28', 'w-[5.5rem]', 'w-24']
const GRID = 'grid grid-cols-[minmax(0,1.5fr)_minmax(0,.8fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1.05fr)_minmax(0,.8fr)_minmax(0,1fr)] items-center gap-3 px-4'

function AppWindow({ scene, tables, rows, started, built }: {
  scene: Scene; tables: number; rows: number; started: boolean; built: boolean
}) {
  const t = useT()
  const making = scene.tables[Math.min(Math.max(tables, 0), scene.tables.length - 1)]
  const status = built ? t('auth.showcase.ready', 'Ready to use')
    : started ? t('auth.showcase.making', 'Setting up {name}').replace('{name}', making) : ''
  const open = tables > 0

  return (
    <div className="mt-3 overflow-hidden rounded-2xl border border-edge bg-panel
                    shadow-[0_1px_2px_rgb(0_0_0/.04),0_28px_56px_-32px_rgb(0_0_0/.28)] dark:shadow-[0_28px_56px_-28px_rgb(0_0_0/.8)]">
      <div className="flex h-10 items-center justify-between gap-3 border-b border-edge px-4 text-[12px]">
        <span className="flex min-w-0 items-center gap-2">
          <span className={`size-3.5 shrink-0 rounded-[5px] transition-colors duration-500 ${started ? scene.mark : 'bg-edge'}`} />
          <Fill on={started} outline="w-16"><span className="font-medium text-fg">{scene.app}</span></Fill>
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-fg-dim">
          {built && <span className="size-1.5 rounded-full bg-ok" />}
          {status}
        </span>
      </div>

      <div className="flex">
        <ul className="w-28 shrink-0 space-y-0.5 border-r border-edge bg-panel-2/60 p-2 text-[12px] xl:w-32">
          {scene.tables.map((name, i) => (
            <li key={name} className={`flex h-7 items-center rounded-lg px-2 transition-colors duration-500
                                       ${i === 0 && open ? 'bg-edge/70 font-medium text-fg' : 'text-fg-mid'}`}>
              <Fill on={i < tables} outline="w-12">{name}</Fill>
            </li>
          ))}
        </ul>

        <div className="min-w-0 flex-1">
          <div className="flex h-12 items-center justify-between px-4">
            <Fill on={open} outline="w-20"><span className="font-display text-[14px] font-semibold text-fg">{scene.tables[0]}</span></Fill>
            <span className={`flex h-6 items-center gap-1 rounded-md bg-fg pl-1.5 pr-2 text-[11px] font-medium text-panel transition-opacity duration-500
                              ${open ? 'opacity-100' : 'opacity-0'}`}>
              <Plus className="size-3" strokeWidth={2.5} />{t('auth.showcase.new', 'New')}
            </span>
          </div>

          <div className={`${GRID} h-7 border-y border-edge bg-panel-2/60 text-[11px] text-fg-dim`}>
            {scene.columns.map((label, i) => (
              <span key={label} className={`truncate transition-opacity duration-500 ${open ? 'opacity-100' : 'opacity-0'}
                                            ${i === 1 ? 'hidden xl:block' : ''} ${i === 2 ? 'pr-3 text-right' : ''}`}>{label}</span>
            ))}
          </div>

          {scene.rows.map((row, i) => {
            const on = i < rows
            return (
              <div key={row.name} className={`${GRID} h-[38px] border-b border-edge/70 text-[12.5px] text-fg-mid last:border-b-0`}>
                <Fill on={on} outline={OUTLINE[i]}><span className="text-fg">{row.name}</span></Fill>
                <Fill on={on} outline="w-14" className="hidden xl:block">{row.detail}</Fill>
                <Fill on={on} outline="ml-auto w-10" className="mr-3 text-right tabular-nums">{row.value}</Fill>
                <Fill on={on} outline="w-14">
                  <span className={`mr-1.5 inline-block size-1.5 rounded-full align-middle ${TONE[row.tone]}`} />{row.status}
                </Fill>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/** A bar where the text will be, then the text. Both are laid out, so the swap moves nothing. */
function Fill({ on, outline, className = '', children }: {
  on: boolean; outline: string; className?: string; children: React.ReactNode
}) {
  return (
    <span className={`relative block min-w-0 ${className}`}>
      <span className={`absolute inset-0 flex items-center transition-opacity duration-300 ${on ? 'opacity-0' : 'opacity-100'}`}>
        <span className={`h-1.5 max-w-full rounded-full bg-edge ${outline}`} />
      </span>
      <span className={`relative block truncate transition-opacity duration-500 ${on ? 'opacity-100' : 'opacity-0'}`}>{children}</span>
    </span>
  )
}
