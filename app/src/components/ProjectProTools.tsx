import { useState } from 'react'
import { ArrowDownToLine, Database, FileCode2 } from 'lucide-react'
import { useT } from '../lib/i18n'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'

export function ProjectProTools({ projectId, plan }: { projectId: string; plan: string }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  if (plan === 'free') return null
  return (
    <>
      <button
        className="inline-flex h-7 items-center rounded-lg border border-edge px-2.5 text-[12px] font-medium text-fg-mid transition-colors hover:border-edge-strong hover:bg-panel-2 hover:text-fg cursor-pointer"
        onClick={() => setOpen(true)}
      >
        {t('pro.tools', 'Pro tools')}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[calc(100%-2rem)] gap-0 overflow-hidden rounded-2xl border border-edge bg-panel p-0 text-fg shadow-2xl sm:max-w-xl">
          <div className="border-b border-edge px-5 py-4 sm:px-6">
            <DialogTitle className="text-[15px] font-semibold">{t('pro.tools', 'Pro tools')}</DialogTitle>
            <DialogDescription className="mt-1 text-[12px] text-fg-dim">
              {t('pro.toolsDescription', 'Export the project database or its source code.')}
            </DialogDescription>
          </div>

          <div className="max-h-[min(70dvh,36rem)] space-y-5 overflow-y-auto p-5 sm:p-6">
            <section className="space-y-2.5">
              <p className="eyebrow">{t('pro.exports', 'Project exports')}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <a
                  href={`/api/projects/${encodeURIComponent(projectId)}/export/sql`}
                  className="group flex min-w-0 items-center gap-3 rounded-xl border border-edge bg-panel px-3.5 py-3 transition-colors hover:border-edge-strong hover:bg-panel-2"
                >
                  <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-edge bg-panel-2 text-fg-mid group-hover:text-fg">
                    <Database className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-fg">{t('pro.sql', 'Export database (SQL)')}</span>
                    <span className="mt-0.5 block text-[11px] text-fg-dim">.sql</span>
                  </span>
                  <ArrowDownToLine className="size-4 shrink-0 text-fg-dim transition-colors group-hover:text-fg" />
                </a>
                <a
                  href={`/api/projects/${encodeURIComponent(projectId)}/export/source`}
                  className="group flex min-w-0 items-center gap-3 rounded-xl border border-edge bg-panel px-3.5 py-3 transition-colors hover:border-edge-strong hover:bg-panel-2"
                >
                  <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-edge bg-panel-2 text-fg-mid group-hover:text-fg">
                    <FileCode2 className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-fg">{t('pro.source', 'Export source ZIP')}</span>
                    <span className="mt-0.5 block text-[11px] text-fg-dim">.zip</span>
                  </span>
                  <ArrowDownToLine className="size-4 shrink-0 text-fg-dim transition-colors group-hover:text-fg" />
                </a>
              </div>
            </section>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
