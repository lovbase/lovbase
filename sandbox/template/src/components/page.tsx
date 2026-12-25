import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Card } from '@/components/ui/card'

/** The column a page sits in: wide margins, and one rhythm between its sections. */
export function Page({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('mx-auto w-full max-w-6xl space-y-6 px-5 py-8 md:px-10 md:py-10', className)}>{children}</div>
}

/** The page's title and one line about it, with its actions (children) on the right. */
export function PageHeader({
  title,
  description,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0 space-y-1.5">
        <h1>{title}</h1>
        {description && <div className="text-sm text-muted-foreground">{description}</div>}
      </div>
      {children && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </header>
  )
}

/** A row of figures in one card, split by hairlines: two to a line where it is narrow. */
export function Stats({ children }: { children: ReactNode }) {
  return (
    <Card className="@container gap-0 py-0">
      <dl className="flex flex-wrap gap-px bg-border">{children}</dl>
    </Card>
  )
}

/** One figure in `Stats`. `hint` says what it is measured against, never a made-up trend. */
export function Stat({ label, value, hint }: { label: ReactNode; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="flex-1 basis-[calc(50%-1px)] bg-card px-5 py-4 @lg:basis-24">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1.5 font-serif text-3xl leading-none tabular-nums">{value}</dd>
      {hint && <dd className="mt-2 text-xs text-muted-foreground">{hint}</dd>}
    </div>
  )
}
