import { useState } from 'react'
import type { FileUIPart } from 'ai'
import { useT } from '../lib/i18n'
import { preparingLabel } from '../lib/chat-recovery'
import { readLayout } from '../lib/layout-prefs'
import { Composer, useComposerHint, type TierOption } from './Composer'
import { OpeningTurn } from './OpeningTurn'
import { LogoLoader, PreviewFrame } from './PreviewState'
import { PANES } from '../lib/panes'

/**
 * The project page, for as long as the project does not exist yet.
 *
 * Creating one takes a few round trips to the database, and that used to be spent on the home page
 * looking at a spinner in a button. Nothing about the page it leads to is unknown in the meantime:
 * the message, the empty preview and the panels are all here already. So the click draws them, and
 * the real page (routes/projects.$projectId.tsx) takes over in the same places. Change the frame
 * there and it has to change here, or the handover shows.
 */
export function ProjectStarting({ prompt, files, since, tiers, tier }: {
  prompt: string; files: FileUIPart[]; since: number; tiers: TierOption[]; tier: string
}) {
  const t = useT()
  const hint = useComposerHint()
  // Only ever drawn after a click, so the cookie is there to read.
  const [{ chatWidth }] = useState(readLayout)
  return (
    <div className="h-screen flex-1 min-w-0 flex">
      <div className="flex-1 min-w-0 min-h-0 flex flex-col panel-card overflow-hidden m-2 sm:ml-0 lb-rise-slow">
        <header className="h-12 shrink-0 flex items-center px-3 gap-3 border-b border-edge bg-panel/40 max-sm:pl-12">
          <span className="text-[14px] font-medium truncate">{t('builder.untitled', 'Untitled project')}</span>
          <span className="max-sm:hidden font-mono text-[11px] text-fg-dim px-1.5 py-0.5 rounded-md border border-edge bg-panel">main</span>
        </header>
        {/* The workspace's toolbar, as it opens: nothing in it does anything without a project. */}
        <div aria-hidden className="h-11 shrink-0 flex items-center gap-2 px-3 border-b border-edge bg-panel/40 overflow-hidden text-[12.5px] text-fg-dim">
          <div className="flex shrink-0 items-center rounded-lg border border-edge bg-panel p-0.5">
            {PANES.map((p, i) => <span key={p.value} className={`px-3 py-1 rounded-md ${i ? '' : 'bg-panel-2 text-fg shadow-sm'}`}>{t(p.key, p.label)}</span>)}
          </div>
          <div className="flex-1 min-w-0 mx-1 h-8 rounded-lg border border-edge bg-panel max-sm:hidden" />
        </div>
        <div className="relative flex-1 min-h-0 bg-panel">
          <PreviewFrame art={<LogoLoader />} title={t('preview.working.title', 'Boris is working on your app')} />
        </div>
      </div>

      <aside className="shrink-0 min-h-0 flex flex-col overflow-hidden py-2 max-sm:fixed max-sm:inset-0 max-sm:z-50 max-sm:w-full! max-sm:py-0 max-sm:bg-ink"
        style={{ width: chatWidth }}>
        <div className="h-full flex flex-col min-h-0 lb-rise-slow">
          <div className="h-12 shrink-0 flex items-center pl-3.5 pr-2 bg-ink">
            <span className="text-[13px] font-medium">{t('builder.chat', 'Chat')}</span>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable]">
            <div className="flex w-full flex-col gap-6 px-4 py-5">
              <OpeningTurn text={prompt} files={files} status={preparingLabel(t)} since={since} />
            </div>
          </div>
          {/* The same box, not yet answering: there is no project to send a second message to. */}
          <div className="shrink-0 bg-ink px-3 pt-3 pb-2" inert>
            <Composer onSubmit={() => {}} status="submitted" tiers={tiers} tier={tier} onTier={() => {}} listFiles={async () => []}
              placeholder={t('chat.placeholder', 'What should change? Schema, interface, data. Use @ to reference a file')} hint={hint} />
          </div>
        </div>
      </aside>
    </div>
  )
}
