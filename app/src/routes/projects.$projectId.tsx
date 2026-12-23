import { ProjectProTools } from '../components/ProjectProTools'
import { UpgradeButton } from '../components/UpgradeButton'
import { CheckoutNotice } from '../components/CheckoutNotice'
import { useEffect, useState } from 'react'
import { PanelRightClose, PanelRightOpen, Zap } from 'lucide-react'
import { Link, createFileRoute, notFound, useNavigate, useRouter} from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { getProjectState, getProjects, switchWorkspace } from '../functions'
import { getLayout } from '../functions/layout'
import { takeStart } from '../lib/handoff'
import { decodeLayout } from '../lib/layout-prefs'
import { Loading } from '../components/ui/loading'
import { Sidebar } from '../components/Sidebar'
import { ShareChip } from '../components/ShareChip'
import { AgentsTab } from '../components/AgentsTab'
import type { Focus } from '../components/Workspace'
import type { AppSketch } from '../lib/sketch'
import { Workspace } from '../components/Workspace'
import { ResizeHandle, useResizable } from '../lib/use-resizable'
import { CHAT_WIDTH, writeLayout } from '../lib/layout-prefs'
import { useT } from '../lib/i18n'
import { PublishChip } from '../components/PublishChip'
import { planOf } from '@lovbase/core/plans'
import { seoNoIndex } from '../lib/seo'

export const Route = createFileRoute('/projects/$projectId')({
  validateSearch: (s: Record<string, unknown>): { app?: string; chat?: true; checkout?: string; canceled?: boolean } => ({
    app: typeof s.app === 'string' ? s.app : undefined,
    // Arriving from a notification about a turn: open the chat, which may be folded away.
    chat: s.chat === true ? true : undefined,
    checkout: typeof s.checkout === 'string' && /^cs_[A-Za-z0-9_]+$/.test(s.checkout) ? s.checkout : undefined,
    canceled: (s.canceled === '1' || s.canceled === 1 || s.canceled === true) ? true : undefined,
  }),
  loader: async ({ params }) => {
    // Arriving from the home composer: everything is already in hand (see lib/handoff.ts), and
    // the layout cookie is readable right here. No request at all between the click and the page.
    const start = takeStart(params.projectId)
    if (start) return { state: start.state, shell: start.shell, layout: decodeLayout(document.cookie), prompt: start.prompt, files: start.files, since: start.since }
    try {
      const [state, shell, layout] = await Promise.all([
        getProjectState({ data: { projectId: params.projectId } }),
        getProjects({ data: { projectId: params.projectId } }),
        // Panel geometry, so the first paint is already the right shape — see lib/layout-prefs.ts.
        getLayout(),
      ])
      return { state, shell, layout, prompt: '', files: [], since: undefined }
    } catch (err) {
      if (err instanceof Error && /not found/i.test(err.message)) throw notFound()
      throw err
    }
  },
  component: Builder,
  // Something on screen while the state loads, rather than the previous page frozen under a
  // cursor that has stopped responding. Quick to appear and held long enough not to flicker.
  pendingComponent: BuilderPending,
  pendingMs: 100,
  pendingMinMs: 300,
  head: ({ loaderData }) => seoNoIndex(`${loaderData?.state.project.name || loaderData?.state.ir.appName || 'Untitled'} · Lovbase`),
  notFoundComponent: () => <ProjectGone />,
  // Anything that is genuinely unexpected still gets a page rather than a blank screen.
  errorComponent: ({ error }) => <ProjectGone message={error instanceof Error ? error.message : undefined} />,
})

/** The frame of the builder with nothing in it yet: the same ground, the same card, a pulse. */
function BuilderPending() {
  return (
    <div className="h-screen flex bg-ink text-fg antialiased">
      <div className="flex-1 min-w-0 min-h-0 flex flex-col panel-card overflow-hidden m-2 relative">
        <Loading cover />
      </div>
    </div>
  )
}

function Builder() {
  const { state, shell, layout, prompt, files, since } = Route.useLoaderData()
  // ProjectStarting already drew this page: it takes over in place, without rising in again.
  // Read once: a reload of the loader's data must not start the animation in the middle of a turn.
  const [rise] = useState(since === undefined ? 'lb-rise-slow' : '')
  const { app: appParam, chat: chatParam } = Route.useSearch()
  const navigate = useNavigate()
  const projectId = state.project.id
  const appId = state.apps.find((a) => a.id === appParam)?.id ?? state.apps[0]?.id ?? projectId
  const [previews, setPreviews] = useState<Record<string, string>>({})
  const previewUrl = previews[appId] ?? ''
  const setPreviewUrl = (u: string) => setPreviews((m) => ({ ...m, [appId]: u }))
  const [previewNonce, setPreviewNonce] = useState(0)
  const t = useT()
  const routerRef = useRouter()
  // Opening a project opens its workspace, so the pages reached from here are about the same one.
  // Done here and not in the loader, which also runs for a link that is only pointed at.
  const enter = useServerFn(switchWorkspace)
  const workspaceId = shell.user.workspace.id
  useEffect(() => { void enter({ data: { workspaceId } }).catch(() => {}) }, [enter, workspaceId])
  const currentApp = state.apps.find((a) => a.id === appId)
  // Chat column collapse, remembered per browser in the layout cookie. ⌘/ toggles it.
  // A prompt handed over from the home page is about to be sent here, so the column opens for it
  // whatever the cookie says — without rewriting the preference behind it.
  const [chatOpen, setChatOpen] = useState(layout.chat || since !== undefined)
  // Asked for once, then dropped from the address, so folding the chat again sticks.
  useEffect(() => {
    if (!chatParam) return
    setChatOpen(true)
    void navigate({ to: '/projects/$projectId', params: { projectId }, search: (s) => ({ ...s, chat: undefined }), replace: true })
  }, [chatParam, navigate, projectId])
  const [focus, setFocus] = useState<Focus | null>(null)
  const [building, setBuilding] = useState(false)
  const [working, setWorking] = useState(!!prompt || files.length > 0)
  const [sketch, setSketch] = useState<AppSketch | null>(null)
  const chat = useResizable(
    layout.chatWidth, CHAT_WIDTH.min, CHAT_WIDTH.max, 'right',
    (w) => writeLayout({ chatWidth: w }),
    // Dragging well past the minimum means "put it away", not "make it 320 wide".
    { below: CHAT_WIDTH.collapse, onCollapse: () => { writeLayout({ chat: false }); setChatOpen(false) } },
  )
  const toggleChat = () => setChatOpen((o) => { writeLayout({ chat: !o }); return !o })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === '/') { e.preventDefault(); toggleChat() } }
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey)
  }, [])


  return (
    <div className="h-screen flex bg-ink text-fg antialiased">
      <Sidebar user={shell.user} workspaces={shell.workspaces} credits={shell.credits} projects={shell.projects} folders={shell.folders}
        used={shell.projects.length} limit={shell.limit} active="projects" onProject projectId={projectId} appId={appId} chatOpen={chatOpen} />

      {/* One card and two rails. The sidebar and the chat are chrome and sit on the page ground;
          the workspace is the thing being built, so it is the only thing lifted into a card. */}
      <div className="flex-1 min-w-0 min-h-0 flex">
      <div className={`flex-1 min-w-0 min-h-0 flex flex-col panel-card overflow-hidden m-2 sm:ml-0 ${rise}`}>
      {/* `[&>*]:shrink-0`: the bar scrolls, so nothing in it should be squeezed — without it
          "Share" folds onto two lines before the row is willing to overflow. */}
      <header className="h-12 shrink-0 flex items-center px-3 gap-3 border-b border-edge bg-panel/40 overflow-x-auto max-sm:pl-12 [&>*]:shrink-0">
        <span className="text-[14px] font-medium truncate max-w-[16rem] max-sm:max-w-[7rem]">
          {state.project.name || (state.ir.entities.length > 0 ? state.ir.appName : t('builder.untitled', 'Untitled project'))}
        </span>
        <span className="max-sm:hidden font-mono text-[11px] text-fg-dim px-1.5 py-0.5 rounded-md border border-edge bg-panel">main</span>
        <div className="ml-auto" />
        {!state.hasKey && (
          <span className="font-mono text-[11px] text-warn hidden lg:inline">
            {t('builder.noModel', 'No model configured → Settings')}
          </span>
        )}
        <ProjectProTools projectId={projectId} plan={shell.user.workspace.plan} />
        <ShareChip projectId={projectId} token={state.project.shareToken} disabled={state.ir.entities.length === 0} />
        <UpgradeButton workspace={shell.user.workspace} source="builder" className="max-sm:hidden flex items-center gap-1.5 px-3 py-1.5 text-[12.5px] rounded-lg bg-accent text-on-accent font-medium hover:bg-accent-soft cursor-pointer">
          <Zap className="size-3.5" /> {t('nav.upgrade', 'Upgrade')}
        </UpgradeButton>
        <PublishChip key={appId} projectId={projectId} appId={appId} appName={state.ir.appName === 'Untitled' ? '' : state.ir.appName}
          url={currentApp?.url ?? null} publishedAt={currentApp?.publishedAt ?? null}
          canCustomise={planOf(state.user?.plan).customSubdomain}
          // Publishing boots and restores the container itself, so it needs a built app, not a
          // live preview. Gating on the preview URL dates from when the preview was the only way
          // an app got built; now that a project opens on its snapshot, it left the button grey
          // on every app that had one.
          disabled={!(currentApp?.built || currentApp?.snapUrl || previewUrl)}
          onChanged={() => routerRef.invalidate()} />
        {/* Closing happens on the chat panel itself; this is only the way back once it is gone. */}
        {!chatOpen && (
          // Pinned on a phone: the bar scrolls, and the way back to the chat is not something to
          // go looking for sideways.
          <button onClick={toggleChat} title={t('builder.expandChat', 'Expand chat (⌘/)')}
            className="size-8 shrink-0 grid place-items-center rounded-lg border border-edge text-fg-dim hover:text-fg hover:border-edge-strong transition-colors cursor-pointer max-sm:sticky max-sm:right-0 max-sm:bg-panel">
            <PanelRightOpen className="size-4" />
          </button>
        )}
      </header>

      <CheckoutNotice sessionId={Route.useSearch().checkout} canceled={Route.useSearch().canceled} />
      <main className="flex-1 min-h-0">
        <Workspace state={state} appId={appId} previewUrl={previewUrl} onPreviewUrl={setPreviewUrl} refreshKey={previewNonce} focus={focus} building={building} working={working} sketch={sketch}
          onSelectApp={(id) => navigate({ to: '/projects/$projectId', params: { projectId }, search: { app: id }, replace: true })} />
      </main>
      </div>

      {chatOpen && <ResizeHandle {...chat.handleProps} />}
      {/* On a phone there is no room for a second column, so the chat is a sheet over the
          workspace instead of a rail beside it. The widths are inline — they are dragged — so the
          override has to be too; `!` is what lets a class beat the style attribute. */}
      <aside className={`shrink-0 min-h-0 flex flex-col overflow-hidden py-2 ${chat.dragging ? '' : 'transition-[width] duration-200'}
                         ${chatOpen ? 'max-sm:fixed max-sm:inset-0 max-sm:z-50 max-sm:w-full! max-sm:py-0 max-sm:bg-ink' : 'max-sm:hidden'}`}
        style={{ width: chatOpen ? chat.width : 0 }}>
        <div className={`h-full flex flex-col min-h-0 ${rise} ${chatOpen ? 'max-sm:w-full!' : ''}`} style={{ width: chat.width }}>
        {/* The panel's own bar: it carries the control for this column, and gives the transcript a
            solid edge to scroll under instead of disappearing beneath a rounded border. */}
        <div className="h-12 shrink-0 flex items-center justify-between pl-3.5 pr-2 bg-ink">
          <span className="text-[13px] font-medium">{t('builder.chat', 'Chat')}</span>
          <button onClick={toggleChat} title={t('builder.collapseChat', 'Collapse chat (⌘/)')}
            className="size-8 grid place-items-center rounded-lg text-fg-dim hover:text-fg hover:bg-panel transition-colors cursor-pointer">
            <PanelRightClose className="size-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0">
        <AgentsTab state={state} appId={appId} initialPrompt={prompt} initialFiles={files} initialSince={since}
          onPreview={setPreviewUrl} onAppChanged={() => setPreviewNonce((n) => n + 1)}
          onFocus={(pane, file) => setFocus({ pane, file, n: Date.now() })}
          onBuilding={setBuilding} onWorking={setWorking} onSketch={setSketch} />
        </div>
        </div>
      </aside>
      </div>
    </div>
  )
}

/** Shown when a project id leads nowhere: deleted, or belonging to another account. */
function ProjectGone({ message }: { message?: string }) {
  const t = useT()
  return (
    <div className="min-h-screen bg-ink text-fg flex flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="text-[15px] font-medium">{message ?? t('builder.gone.title', 'Project not found')}</p>
      <p className="text-[13px] text-fg-dim max-w-sm">{t('builder.gone.hint', 'It may have been deleted, or it belongs to another account.')}</p>
      <Link to="/home" className="px-3.5 py-2 rounded-lg bg-fg text-ink text-[12.5px] font-medium">{t('builder.gone.home', 'Back to home')}</Link>
    </div>
  )
}
