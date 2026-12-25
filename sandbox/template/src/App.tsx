import { useEffect, useState } from 'react'
import { NavLink, Navigate, Route, Routes, useParams } from 'react-router'
import { Menu, Table2 } from 'lucide-react'
import { schema, type IR } from '@/lib/lovbase'
import { cn } from '@/lib/utils'
import { Page } from '@/components/page'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { TablePage, starterText } from '@/pages/TablePage'

// Starter shell: a sidebar with one route per entity and a generic table page.
// pi replaces/extends this with the real app. Keep data access in @/lib/lovbase.
export function App() {
  const [ir, setIr] = useState<IR | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    schema().then(setIr)
  }, [])

  if (!ir) {
    return (
      <Page>
        <Skeleton className="h-9 w-48" />
        <Skeleton className="h-64 w-full rounded-xl" />
      </Page>
    )
  }

  const text = starterText(ir)
  const first = ir.entities[0]

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground sm:flex-row">
      <aside className="sticky top-0 hidden h-screen w-56 shrink-0 flex-col border-r bg-sidebar sm:flex">
        <AppName name={ir.appName} className="px-4 pt-5 pb-4" />
        <Navigation ir={ir} label={text.pages} />
      </aside>

      <header className="sticky top-0 z-10 flex items-center gap-2 border-b bg-sidebar px-3 py-2 sm:hidden">
        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetTrigger render={<Button variant="ghost" size="icon" aria-label={text.pages} />}>
            <Menu />
          </SheetTrigger>
          <SheetContent side="left" className="gap-0 bg-sidebar">
            <SheetTitle className="px-4 pt-4 pb-3">{ir.appName}</SheetTitle>
            <Navigation ir={ir} label={text.pages} onNavigate={() => setMenuOpen(false)} />
          </SheetContent>
        </Sheet>
        <AppName name={ir.appName} />
      </header>

      <main className="min-w-0 flex-1">
        <Routes>
          {/* Not "/": the stored build opens at an address of its own. */}
          <Route
            path="*"
            element={
              first ? (
                <Navigate to={`/t/${first.dbName}`} replace />
              ) : (
                <p className="p-10 text-muted-foreground">{text.noTables}</p>
              )
            }
          />
          <Route path="/t/:table" element={<TableRoute ir={ir} />} />
        </Routes>
      </main>
    </div>
  )
}

function AppName({ name, className }: { name: string; className?: string }) {
  return (
    <div className={cn('flex min-w-0 items-center gap-2.5', className)}>
      <span
        aria-hidden
        className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary font-serif text-sm font-medium text-primary-foreground"
      >
        {[...name.trim()][0]?.toUpperCase()}
      </span>
      <span className="truncate text-sm font-semibold">{name}</span>
    </div>
  )
}

function Navigation({ ir, label, onNavigate }: { ir: IR; label: string; onNavigate?: () => void }) {
  return (
    <nav aria-label={label} className="flex-1 space-y-0.5 overflow-y-auto px-2 pb-4">
      {ir.entities.map((entity) => (
        <NavLink
          key={entity.id}
          to={`/t/${entity.dbName}`}
          onClick={onNavigate}
          className={({ isActive }) =>
            cn(
              'flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm transition-colors',
              isActive
                ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground',
            )
          }
        >
          <Table2 className="size-4 shrink-0" />
          <span className="truncate">{entity.name}</span>
        </NavLink>
      ))}
    </nav>
  )
}

function TableRoute({ ir }: { ir: IR }) {
  const { table } = useParams()
  const entity = ir.entities.find((e) => e.dbName === table)
  if (!entity) return <p className="p-10 text-muted-foreground">{starterText(ir).notFound}</p>
  return <TablePage key={entity.id} entity={entity} ir={ir} />
}
