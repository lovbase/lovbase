import { useState } from 'react'
import { Check } from 'lucide-react'
import { useT } from '../lib/i18n'
import { activePage, type AppSketch as Sketch, type PageStatus, type SketchBlock } from '../lib/sketch'
import { cn } from '../lib/utils'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card'
import { Input } from './ui/input'
import { Skeleton } from './ui/skeleton'
import { Spinner } from './ui/spinner'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table'

/**
 * The app before there is one: the pages the agent said it will build, drawn as it says so, then
 * ticked off as each is written. It wears the generated app's own look rather than the platform's
 * (`.lb-sketch`), so the real thing replacing it reads as filling in and not as a change of screen.
 *
 * Names are real, values never are: a made-up customer in a sketch is a customer somebody looks for.
 */
export function AppSketch({ sketch, appName }: { sketch: Sketch; appName: string }) {
  const t = useT()
  // A page picked by hand stays picked; until then the view goes where the work is.
  const [picked, setPicked] = useState<number | null>(null)
  const index = Math.min(picked ?? activePage(sketch), Math.max(0, sketch.pages.length - 1))
  const page = sketch.pages[index]
  return (
    <div className="lb-sketch @container relative flex h-full bg-background text-foreground">
      <aside className="hidden w-52 shrink-0 flex-col border-r bg-(--sidebar) @2xl:flex">
        <div className="flex items-center gap-2.5 px-4 pt-5 pb-4 text-sm font-semibold">
          <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary font-serif font-medium text-primary-foreground">{[...appName.trim()][0]?.toUpperCase()}</span>
          <span className="truncate">{appName}</span>
        </div>
        <nav className="space-y-0.5 px-2" aria-label={t('sketch.pages', 'Pages')}>
          {sketch.pages.map((p, i) => (
            <button key={i} type="button" onClick={() => setPicked(i)} aria-current={i === index ? 'page' : undefined}
              className={cn('lb-rise flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm',
                i === index ? 'bg-(--sidebar-accent) font-medium' : 'text-muted-foreground hover:bg-(--sidebar-accent)/60')}>
              <span className="min-w-0 flex-1 truncate">{p.title}</span>
              <StatusMark status={p.status} />
            </button>
          ))}
          {sketch.drawing && <Skeleton className="mx-2.5 my-2 h-4 w-24" />}
        </nav>
      </aside>

      <div className="min-w-0 flex-1 overflow-y-auto">
        <div key={index} className="space-y-6 p-6 pb-20 @4xl:p-8 @4xl:pb-20">
          {page ? (
            <>
              <div className="lb-rise flex items-end justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <h2 className="truncate font-serif text-3xl font-medium tracking-tight">{page.title}</h2>
                  {page.description && <p className="text-sm text-muted-foreground">{page.description}</p>}
                </div>
                {page.action && <Button tabIndex={-1} aria-hidden className="lb-rise pointer-events-none">{page.action}</Button>}
              </div>
              {/* A block whose kind has arrived and whose words have not is the placeholder below, not an empty box. */}
              {page.blocks.filter((b) => b.labels.length > 0).map((block, i) => <div key={i} className="lb-rise"><Block block={block} /></div>)}
              {sketch.drawing && <Skeleton className="h-24 w-full rounded-xl" />}
            </>
          ) : (
            <><Skeleton className="h-7 w-40" /><Skeleton className="h-24 w-full rounded-xl" /><Skeleton className="h-48 w-full rounded-xl" /></>
          )}
        </div>
      </div>
      <Progress sketch={sketch} />
    </div>
  )
}

function StatusMark({ status }: { status: PageStatus }) {
  const t = useT()
  if (status === 'waiting') return null
  return status === 'writing'
    ? <Spinner className="size-3.5" aria-hidden={false} role="img" aria-label={t('sketch.page.writing', 'Being built')} />
    : <Check className="size-3.5 shrink-0" role="img" aria-label={t('sketch.page.done', 'Built')} />
}

/** Says that this is a drawing, and how far the real one has got. */
function Progress({ sketch }: { sketch: Sketch }) {
  const t = useT()
  const total = sketch.pages.length
  const done = sketch.pages.filter((p) => p.status === 'done').length
  const writing = sketch.pages.find((p) => p.status === 'writing')
  const text = sketch.drawing ? t('sketch.drawing', 'Sketching the interface…')
    : sketch.ready ? t('sketch.opening', 'Opening the real app…')
    : done === total ? t('sketch.checking', 'All pages built, checking them…')
    : writing ? t('sketch.building', 'Building “{page}”').replace('{page}', writing.title)
    : t('sketch.preparing', 'Building the real pages…')
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center px-4">
      <div role="status" className="flex max-w-full items-center gap-2 rounded-full border bg-card px-3.5 py-2 text-xs shadow-lg">
        <Spinner className="size-3.5 text-muted-foreground" />
        <Badge variant="secondary">{t('sketch.badge', 'Sketch')}</Badge>
        <span className="truncate">{text}</span>
        {!sketch.drawing && !sketch.ready && <span className="shrink-0 text-muted-foreground tabular-nums">{done}/{total}</span>}
      </div>
    </div>
  )
}

/** Uneven on purpose, and the same on every render: a bar that changed width per token would flicker. */
const WIDTHS = ['w-3/4', 'w-1/2', 'w-2/3', 'w-2/5', 'w-3/5']
const Bar = ({ n, className }: { n: number; className?: string }) => <Skeleton className={cn('h-3', WIDTHS[n % WIDTHS.length], className)} />

function Block({ block }: { block: SketchBlock }) {
  const { type, title, labels } = block
  if (type === 'stats') return (
    <Card className="@container gap-0 py-0">
      <div className="flex flex-wrap gap-px bg-border">
        {labels.map((label, i) => (
          <div key={i} className="lb-rise flex-1 basis-[calc(50%-1px)] space-y-2.5 bg-card px-5 py-4 @lg:basis-24">
            <p className="truncate text-xs text-muted-foreground">{label}</p>
            <Skeleton className="h-7 w-16" />
          </div>
        ))}
      </div>
    </Card>
  )
  if (type === 'board') return (
    <section className="space-y-3">
      {title && <h3 className="text-sm font-medium">{title}</h3>}
      <div className="flex gap-4 overflow-hidden">
        {labels.map((label, i) => (
          <div key={i} className="lb-rise min-w-40 flex-1 space-y-2 rounded-xl bg-muted/50 p-2.5">
            <p className="truncate px-1 text-xs font-medium text-muted-foreground">{label}</p>
            {Array.from({ length: 3 - (i % 3) }, (_, n) => (
              <Card key={n} size="sm"><CardContent className="space-y-2"><Bar n={i + n} /><Bar n={i + n + 3} /></CardContent></Card>
            ))}
          </div>
        ))}
      </div>
    </section>
  )
  if (type === 'form') return (
    <Card>
      {title && <CardHeader><CardTitle>{title}</CardTitle></CardHeader>}
      <CardContent className="grid gap-4 @2xl:grid-cols-2">
        {labels.map((label, i) => (
          <div key={i} className="lb-rise space-y-1.5">
            <p className="truncate text-sm font-medium">{label}</p>
            <Input disabled tabIndex={-1} aria-label={label} />
          </div>
        ))}
      </CardContent>
    </Card>
  )
  return (
    <section className="space-y-3">
      {title && <h3 className="text-sm font-medium">{title}</h3>}
      <Card className="gap-0 py-0">
        <Table>
          <TableHeader><TableRow>{labels.map((label, i) => <TableHead key={i} className="lb-rise px-4 text-xs text-muted-foreground">{label}</TableHead>)}</TableRow></TableHeader>
          <TableBody>
            {labels.length > 0 && Array.from({ length: 5 }, (_, row) => (
              <TableRow key={row}>{labels.map((_label, i) => <TableCell key={i} className="px-4 py-3.5"><Bar n={row + i * 2} /></TableCell>)}</TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
    </section>
  )
}
