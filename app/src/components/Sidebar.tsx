import { UpgradeButton, canUpgradeFrom, useUpgrade } from './UpgradeButton'
import { useEffect, useState, type ReactNode } from 'react'
import { writeLayout } from '../lib/layout-prefs'
import { Avatar } from './Avatar'
import { useLayout } from '../lib/layout-context'
import { Link, useRouter } from '@tanstack/react-router'
import { usd } from '@lovbase/core/billing'
import { useServerFn } from '@tanstack/react-start'
import {
  ChevronDown, ChevronRight, ChevronsUpDown, Folder, FolderPlus, Home, LayoutGrid, Link2, LogOut, Menu, MoreHorizontal,
  PanelLeftClose, Plug, Search, ShieldCheck, Sparkles, Star, User, X, Zap,
} from 'lucide-react'
import { CommandPalette, type PaletteProject } from './CommandPalette'
import { McpDialog, type McpDialogTab } from './McpDialog'
import { ConnectorsDialog } from './ConnectorsDialog'
import { FeedbackDialog } from './FeedbackDialog'
import { SettingsDialog, openSettings } from './SettingsDialog'
import { BuildNotifications } from './BuildNotifications'
import { MessageSquare } from 'lucide-react'
import { folderCreate, folderDelete, folderRename } from '../functions'
import { planOf } from '@lovbase/core/plans'
import { useT } from '../lib/i18n'
import { Logo } from './Logo'
import { signOut } from '../lib/auth-client'
import { identify, resetIdentity } from '../lib/posthog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export type SidebarProject = PaletteProject & { folderId: string | null }
export type SidebarFolder = { id: string; name: string }
/** 'all' | 'starred' | 'mine' | 'folder:<id>' */
export type View = string

// ── Motion model (the shadcn Sidebar approach) ──
// Only the container width animates. Every row keeps the same left padding and icon position in both
// states; labels never wrap (nowrap + clip) and simply fade. Sub-lists fold via grid-rows so nothing
// below them jumps. Main content resizes in the same 200ms so the two motions read as one.
const EASE = 'duration-200 ease-[cubic-bezier(.2,0,0,1)] motion-reduce:transition-none'

/**
 * Folds its content by height; used for everything that only exists in the expanded state.
 *
 * Defined at module scope on purpose. Declared inside the component it is a new component type
 * on every render, so React unmounts the subtree and mounts a fresh one — the node has no
 * previous height to animate from and the transition never runs. The 1fr↔0fr grid trick was
 * already here; it just never got the chance.
 */
function Fold({ show, children }: { show: boolean; children: ReactNode }) {
  return (
    <div className={`grid transition-[grid-template-rows,opacity] ${EASE} ${show ? '[grid-template-rows:1fr] opacity-100' : '[grid-template-rows:0fr] opacity-0 pointer-events-none'}`}>
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  )
}

export function Sidebar({ user, credits, projects, folders, used, limit, active, view = 'all', onProject = false, projectId }: {
  user: { name: string; email: string; image?: string | null; isAdmin?: boolean; plan?: string }
  credits?: MeterBalance
  projects: SidebarProject[]
  folders: SidebarFolder[]
  used: number
  limit: number | null
  active: 'home' | 'projects' | 'settings' | 'admin'
  view?: View
  onProject?: boolean
  projectId?: string
}) {
  // The plan card is a nudge; someone who has read it can fold it to one line. Per browser only.
  const [meterHidden, setMeterHidden] = useState(false)
  useEffect(() => { try { setMeterHidden(localStorage.getItem(METER_KEY) === '1') } catch {} }, [])
  const setMeter = (hidden: boolean) => { setMeterHidden(hidden); try { localStorage.setItem(METER_KEY, hidden ? '1' : '0') } catch {} }
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [connectorsOpen, setConnectorsOpen] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [mcpOpen, setMcpOpen] = useState(false)
  const [mcpContext, setMcpContext] = useState<{ initialTab: McpDialogTab; returnTo: 'settings' | 'dialog' }>({ initialTab: 'clients', returnTo: 'dialog' })
  useEffect(() => {
    const handleReturn = () => {
      const params = new URLSearchParams(window.location.hash.slice(1))
      if (params.has('mcp')) {
        setMcpContext({ initialTab: 'tools', returnTo: params.get('view') === 'settings' ? 'settings' : 'dialog' })
        setMcpOpen(true)
      }
      if (params.has('connections') && params.get('view') === 'dialog') setConnectorsOpen(true)
    }
    handleReturn()
    window.addEventListener('hashchange', handleReturn)
    return () => window.removeEventListener('hashchange', handleReturn)
  }, [])
  const router = useRouter()
  const t = useT()
  // The sidebar renders on every signed-in page, so it is where the session becomes a person.
  useEffect(() => { identify({ id: user.email, email: user.email, plan: user.plan, isAdmin: user.isAdmin }) }, [user.email, user.plan])
  const planName = planOf(user.plan).name
  const canUpgrade = canUpgradeFrom(user.plan)
  // "3/10 projects", or just "3 projects" on a plan that does not count them.
  const usedOf = limit === null ? String(used) : `${used}/${limit}`
  const upgrade = useUpgrade(user.plan ?? 'free')
  const createF = useServerFn(folderCreate)
  const renameF = useServerFn(folderRename)
  const deleteF = useServerFn(folderDelete)
  const layout = useLayout()
  const [open, setOpen] = useState(onProject ? layout.sidebarProject : layout.sidebar)
  const [projectsOpen, setProjectsOpen] = useState(true)
  // On a phone the rail cannot be a rail: at 375px it is the whole screen. Below `sm` it slides in
  // over the page instead, and this is the only state that says so — the collapsed/expanded cookie
  // stays the desktop's, so opening the drawer on a phone does not re-open the rail on a laptop.
  const [drawer, setDrawer] = useState(false)
  const [editing, setEditing] = useState<{ id: string | 'new'; name: string } | null>(null)
  // Two fields, because the two contexts want different things: on a project page the preview is
  // the work and the rail starts collapsed, everywhere else the nav starts open. One shared field
  // would make collapsing here collapse the home page too. The value arrives from the cookie the
  // server already read, so the rail renders at its real width and nothing corrects it afterwards.
  const field = onProject ? 'sidebarProject' : 'sidebar'
  const toggle = () => setOpen((o) => { writeLayout({ [field]: !o }); return !o })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === 'b') { e.preventDefault(); toggle() } }
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey)
  }, [])

  async function commitEdit() {
    if (!editing) return
    const name = editing.name.trim()
    try {
      if (!name) return
      if (editing.id === 'new') await createF({ data: { name } })
      else await renameF({ data: { id: editing.id, name } })
      router.invalidate()
    } finally { setEditing(null) }
  }

  const isProjects = active === 'projects'
  // Fixed geometry: 8px gutter + 36px row = icons sit at x=8+10 in both states.
  const rowCls = (on: boolean) =>
    `group flex items-center gap-2.5 h-9 pl-2.5 pr-2 rounded-lg text-[13.5px] whitespace-nowrap overflow-hidden transition-colors ${
      on ? 'bg-panel-2 text-fg' : 'text-fg-mid hover:text-fg hover:bg-panel-2/70'}`
  const fade = `transition-opacity ${EASE} ${open ? 'opacity-100' : 'opacity-0 pointer-events-none'}`
  const Row = ({ on, icon, text, to, search, onClick, right }: {
    on: boolean; icon: ReactNode; text: string; to?: string; search?: Record<string, string>; onClick?: () => void; right?: ReactNode
  }) => {
    const inner = <>{icon}<span className={`truncate ${fade}`}>{text}</span>{right && <span className={`ml-auto ${fade}`}>{right}</span>}</>
    const el = to
      ? <Link to={to as any} search={(search ?? {}) as any} className={rowCls(on)}>{inner}</Link>
      : <button onClick={onClick} className={`${rowCls(on)} w-full cursor-pointer`}>{inner}</button>
    return open ? el : (
      <Tooltip><TooltipTrigger render={<span className="block" />}>{el}</TooltipTrigger><TooltipContent side="right">{text}</TooltipContent></Tooltip>
    )
  }
  return (
    <>
    <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} projects={projects} isAdmin={!!user.isAdmin} ownerName={user.name || user.email} />
    <McpDialog open={mcpOpen} onOpenChange={setMcpOpen} projectId={projectId} {...mcpContext} />
    <ConnectorsDialog open={connectorsOpen} onOpenChange={setConnectorsOpen} projectId={projectId} />
    <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} projectId={projectId} />
    <SettingsDialog used={used} limit={limit} />
    {/* The way back in. Fixed, because every page that has a sidebar scrolls its own content. */}
    <button onClick={() => setDrawer(true)} title={t('nav.menu', 'Menu')}
      className={`sm:hidden fixed top-2.5 left-2.5 z-40 size-9 grid place-items-center rounded-lg border border-edge bg-panel/90 backdrop-blur text-fg-mid
                  transition-opacity ${drawer ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>
      <Menu className="size-4" />
    </button>
    <button aria-label={t('nav.closeMenu', 'Close menu')} onClick={() => setDrawer(false)}
      className={`sm:hidden fixed inset-0 z-40 bg-black/55 transition-opacity ${drawer ? 'opacity-100' : 'opacity-0 pointer-events-none'}`} />
    <aside
      // A tap that goes somewhere closes the drawer behind itself; on a phone the page it opened
      // is otherwise hidden under the thing that opened it.
      onClick={(e) => { if ((e.target as HTMLElement).closest('a')) setDrawer(false) }}
      className={`shrink-0 h-screen sticky top-0 bg-ink flex flex-col overflow-hidden transition-[width] ${EASE} ${open ? 'w-64' : 'w-14'}
                  max-sm:fixed max-sm:inset-y-0 max-sm:left-0 max-sm:z-50 max-sm:w-64! max-sm:border-r max-sm:border-edge
                  max-sm:transition-transform ${drawer ? 'max-sm:translate-x-0' : 'max-sm:-translate-x-full'}`}>
      {/* brand row: logo fixed at the left; in the collapsed state the logo is the expand control */}
      <div className="h-14 flex items-center pl-3.5 pr-3 shrink-0">
        <button onClick={toggle} disabled={open} title={open ? undefined : t('nav.expandSidebar', 'Expand sidebar (⌘B)')}
          className={`flex items-center rounded-lg ${open ? 'gap-2.5 cursor-default' : 'gap-0 cursor-pointer hover:bg-panel-2 -ml-1.5 p-1.5'}`}>
          <Logo />
          <span className={`text-[15px] font-semibold tracking-tight whitespace-nowrap overflow-hidden transition-all ${EASE} ${open ? 'opacity-100 max-w-[7rem]' : 'opacity-0 max-w-0 pointer-events-none'}`}>Lovbase</span>
        </button>
        <button onClick={toggle} title={t('nav.collapseSidebar', 'Collapse sidebar (⌘B)')}
          className={`max-sm:hidden ml-auto size-8 grid place-items-center rounded-lg text-fg-dim hover:text-fg hover:bg-panel-2 transition-colors cursor-pointer ${fade}`}>
          <PanelLeftClose className="size-4" />
        </button>
        {/* The drawer closes rather than collapses: a 56px rail over the page helps nobody. */}
        <button onClick={() => setDrawer(false)} title={t('nav.closeMenu', 'Close menu')}
          className="sm:hidden ml-auto size-8 grid place-items-center rounded-lg text-fg-dim hover:text-fg hover:bg-panel-2 transition-colors cursor-pointer">
          <X className="size-4" />
        </button>
      </div>

      <nav className="px-2 space-y-0.5">
        <Row on={active === 'home'} icon={<Home className="size-4 shrink-0" />} text={t('nav.home', 'Home')} to="/home" />
        <Row on={false} icon={<Search className="size-4 shrink-0" />} text={t('nav.search', 'Search')} onClick={() => setPaletteOpen(true)}
          right={<kbd className="text-[10.5px] text-fg-dim border border-edge rounded px-1.5 py-px bg-panel">⌘K</kbd>} />
        <Row on={connectorsOpen} icon={<Link2 className="size-4 shrink-0" />} text={t('connectors.title', 'Connectors')}
          onClick={() => { setDrawer(false); setConnectorsOpen(true) }} />
        <Row on={mcpOpen} icon={<Plug className="size-4 shrink-0" />} text="MCP"
          onClick={() => { setDrawer(false); setMcpContext({ initialTab: 'clients', returnTo: 'dialog' }); setMcpOpen(true) }} />
      </nav>

      <div className="px-2 mt-5 space-y-0.5 min-h-0 overflow-y-auto overflow-x-hidden">
        <Fold show={open}><p className="eyebrow px-2.5 mb-1.5">{t('nav.projects', 'Projects')}</p></Fold>
        <div className={`${rowCls(isProjects && view === 'all')} relative`}>
          <Link to="/projects" search={{}} className="absolute inset-0" aria-label={t('nav.allProjects', 'All projects')} />
          <LayoutGrid className="size-4 shrink-0 relative" />
          <span className={`truncate relative pointer-events-none ${fade}`}>{t('nav.allProjects', 'All projects')}</span>
          <span className={`ml-auto flex items-center gap-1 relative ${fade}`}>
            <button onClick={() => setEditing({ id: 'new', name: '' })} title={t('nav.newFolder', 'New folder')}
              className="opacity-0 group-hover:opacity-100 text-fg-dim hover:text-fg cursor-pointer p-0.5"><FolderPlus className="size-3.5" /></button>
            <button onClick={() => setProjectsOpen((o) => !o)} className="text-fg-dim hover:text-fg cursor-pointer p-0.5">
              {projectsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            </button>
          </span>
        </div>
        <Fold show={open && projectsOpen}>
          <div className="ml-4 pl-2 border-l border-edge space-y-0.5 py-0.5">
            {folders.length === 0 && editing?.id !== 'new' && (
              <button onClick={() => setEditing({ id: 'new', name: '' })} className="flex items-center gap-2 w-full px-2 py-1.5 text-[12.5px] text-fg-dim hover:text-fg cursor-pointer whitespace-nowrap">
                {t('nav.folders.none', 'No folders')} <FolderPlus className="size-3.5 ml-auto" />
              </button>
            )}
            {folders.map((f) => editing?.id === f.id ? (
              <FolderInput key={f.id} value={editing.name} onChange={(name) => setEditing({ id: f.id, name })} onDone={commitEdit} onCancel={() => setEditing(null)} />
            ) : (
              <div key={f.id} className={`group/f flex items-center gap-2 rounded-md text-[13px] whitespace-nowrap ${view === `folder:${f.id}` ? 'bg-panel-2 text-fg' : 'text-fg-mid hover:text-fg hover:bg-panel-2/70'}`}>
                <Link to="/projects" search={{ view: `folder:${f.id}` }} className="flex items-center gap-2 flex-1 min-w-0 px-2 py-1.5"><Folder className="size-3.5 shrink-0" /><span className="truncate">{f.name}</span></Link>
                <DropdownMenu>
                  <DropdownMenuTrigger render={<button className="opacity-0 group-hover/f:opacity-100 data-[popup-open]:opacity-100 mr-1 text-fg-dim hover:text-fg cursor-pointer" />}><MoreHorizontal className="size-3.5" /></DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuItem onClick={() => setEditing({ id: f.id, name: f.name })}>{t('nav.folders.rename', 'Rename')}</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => deleteF({ data: { id: f.id } }).then(() => router.invalidate())}>{t('nav.folders.delete', 'Delete folder')}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ))}
            {editing?.id === 'new' && <FolderInput value={editing.name} onChange={(name) => setEditing({ id: 'new', name })} onDone={commitEdit} onCancel={() => setEditing(null)} />}
          </div>
        </Fold>
        <Row on={isProjects && view === 'starred'} icon={<Star className="size-4 shrink-0" />} text={t('nav.starred', 'Starred')} to="/projects" search={{ view: 'starred' }} />
        <Row on={isProjects && view === 'mine'} icon={<User className="size-4 shrink-0" />} text={t('nav.mine', 'Created by me')} to="/projects" search={{ view: 'mine' }} />

        <Fold show={open && projects.length > 0}>
          <div className="pt-5">
            <p className="eyebrow px-2.5 mb-1.5">{t('nav.recent', 'Recent')}</p>
            {/* Cards, not lines: each project is a thing with an identity, and a coloured initial
                is enough of one to find it again by eye. The hue is the name's, so it never moves. */}
            <div className="space-y-1.5">
              {projects.slice(0, 6).map((p) => {
                const name = p.name || t('builder.untitled', 'Untitled project')
                return (
                  <Link key={p.id} to="/projects/$projectId" params={{ projectId: p.id }}
                    className="flex items-center gap-2.5 px-2.5 py-2 rounded-xl border border-edge bg-panel text-[13px] text-fg
                               hover:border-edge-strong hover:shadow-[0_2px_8px_-4px_rgb(0_0_0/.15)] transition-all whitespace-nowrap">
                    <Badge name={name} />
                    <span className="truncate">{name}</span>
                  </Link>
                )
              })}
            </div>
          </div>
        </Fold>
      </div>

      <div className="mt-auto p-2 space-y-2">
        <BuildNotifications userKey={user.email} expanded={open} />
        <Row on={false} icon={<MessageSquare className="size-4 shrink-0" />} text={t('feedback.title', 'Feedback')} onClick={() => { setDrawer(false); setFeedbackOpen(true) }} />
        <Fold show={open && meterHidden}>
          <button onClick={() => setMeter(false)} title={t('nav.meterShow', 'Show plan and usage')}
            className="w-full h-9 flex items-center gap-2.5 px-2.5 rounded-lg text-[13px] text-fg-mid hover:text-fg hover:bg-panel-2 transition-colors cursor-pointer whitespace-nowrap">
            <Sparkles className="size-4 shrink-0" />
            <span className="flex-1 text-left truncate">{credits ? meterLabel(credits, t) : `${planName} · ${usedOf} ${t('nav.projectsUnit', 'projects')}`}</span>
            <ChevronRight className="size-3.5 -rotate-90 text-fg-dim" />
          </button>
        </Fold>
        <Fold show={open && !meterHidden}>
          <div className="group/meter relative rounded-xl border border-edge bg-panel px-3.5 py-3 whitespace-nowrap">
            <button onClick={() => setMeter(true)} aria-label={t('nav.meterHide', 'Hide')} title={t('nav.meterHide', 'Hide')}
              className="absolute -top-2 -right-2 size-5 grid place-items-center rounded-full border border-edge bg-panel text-fg-dim hover:text-fg shadow-sm opacity-0 group-hover/meter:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer">
              <X className="size-3" />
            </button>
            {credits ? <UsageMeter balance={credits} t={t} /> : (
              <div className="flex items-center gap-2">
                <span className="size-7 rounded-md bg-panel-2 text-fg grid place-items-center shrink-0"><Sparkles className="size-4" /></span>
                <div className="min-w-0"><p className="text-[13px] font-medium leading-tight">{planName}</p><p className="text-[11.5px] text-fg-dim">{usedOf} {t('nav.projectsUnit', 'projects')}</p></div>
              </div>
            )}
            {canUpgrade
              ? <UpgradeButton plan={user.plan ?? 'free'} source="sidebar" className="mt-3 w-full inline-flex items-center justify-center h-8 rounded-lg bg-fg text-ink text-[12.5px] font-medium hover:opacity-90 transition-opacity">{t('nav.upgradePlan', 'Upgrade plan')}</UpgradeButton>
              : <button onClick={() => openSettings('billing')} className="mt-3 w-full inline-flex items-center justify-center h-8 rounded-lg border border-edge text-fg-mid hover:text-fg text-[12.5px] cursor-pointer">{t('nav.usage', 'Usage')}</button>}
          </div>
        </Fold>
        <Fold show={!open}>
          <Tooltip>
            <TooltipTrigger render={<button aria-label={canUpgrade ? t('nav.upgradePlan', 'Upgrade plan') : t('nav.usage', 'Usage')} onClick={() => canUpgrade ? upgrade.open() : openSettings('billing')} className="h-9 w-10 grid place-items-center rounded-lg text-fg-mid hover:text-fg hover:bg-panel-2 cursor-pointer" />}><Sparkles className="size-4" /></TooltipTrigger>
            <TooltipContent side="right">{credits ? meterLabel(credits, t) : canUpgrade ? t('nav.upgradePlan', 'Upgrade plan') : t('nav.usage', 'Usage')}</TooltipContent>
          </Tooltip>
        </Fold>
        {/* account: at the foot, where a person looks for themselves rather than at the top of a nav */}
      <div>
        <DropdownMenu>
          <DropdownMenuTrigger render={<button className={`h-11 flex items-center rounded-lg transition-colors cursor-pointer text-left overflow-hidden whitespace-nowrap ${open ? 'w-full gap-2.5 px-2 border border-edge bg-panel hover:border-edge-strong' : 'w-10 mx-auto justify-center hover:bg-panel-2'}`} />}>
            <Avatar src={user.image} seed={user.email} name={user.name || user.email} size={24} />
            <span className={`flex-1 min-w-0 ${open ? '' : 'hidden'} ${fade}`}>
              <span className="block text-[13px] font-medium truncate leading-tight">{t('nav.ownersLovbase', "{name}'s Lovbase").replace('{name}', user.name || user.email)}</span>
              <span className="block text-[11px] text-fg-dim leading-tight">{planName} · {usedOf} {t('nav.projectsUnit', 'projects')}</span>
            </span>
            <ChevronsUpDown className={`size-4 text-fg-dim shrink-0 ${open ? '' : 'hidden'} ${fade}`} />
          </DropdownMenuTrigger>
          {/* As wide as the account row it opens from, so the two read as one control. */}
          <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-(--anchor-width) min-w-60 p-1.5">
            <DropdownMenuGroup>
              <DropdownMenuLabel className="flex items-center gap-2.5 px-2 pt-1.5 pb-2 text-fg">
                <Avatar src={user.image} seed={user.email} name={user.name || user.email} size={28} className="rounded-md" />
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium truncate leading-tight">{t('nav.ownersLovbase', "{name}'s Lovbase").replace('{name}', user.name || user.email)}</span>
                  <span className="block text-[11.5px] text-fg-dim font-normal leading-tight mt-0.5">{t('nav.planMember', '{plan} · 1 member').replace('{plan}', planName)}</span>
                </span>
              </DropdownMenuLabel>
              {limit !== null && <div className="px-2 pb-2">
                <div className="flex items-center justify-between text-[11.5px] mb-1.5"><span className="text-fg-mid">{t('account.projectQuota', 'Project quota')}</span><span className="text-fg-dim tabular-nums">{used} / {limit}</span></div>
                <div className="h-1 rounded-full bg-panel-2 overflow-hidden"><div className="h-full bg-fg rounded-full" style={{ width: `${Math.min(100, (used / Math.max(1, limit)) * 100)}%` }} /></div>
              </div>}
            </DropdownMenuGroup>
            <DropdownMenuSeparator className="my-1" />
            <DropdownMenuItem onClick={() => openSettings('account')} className={MENU_ITEM}><User /> {t('nav.settingsDialog', 'Settings')}</DropdownMenuItem>
            {user.isAdmin && <DropdownMenuItem render={<Link to="/admin" />} className={MENU_ITEM}><ShieldCheck /> {t('nav.admin', 'Admin')}</DropdownMenuItem>}
            {canUpgrade && (
              // The accent is set explicitly: the item's highlighted state recolours descendants.
              <DropdownMenuItem onClick={upgrade.open} className={MENU_ITEM} style={{ color: 'var(--t-accent)' }}>
                <Zap style={{ color: 'var(--t-accent)' }} /> {t('nav.upgradePlan', 'Upgrade plan')}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator className="my-1" />
            <DropdownMenuItem onClick={() => { resetIdentity(); void signOut().then(() => { location.href = '/login' }) }} className={MENU_ITEM}><LogOut /> {t('nav.signout', 'Sign out')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      </div>
    </aside>
    </>
  )
}

const METER_KEY = 'lb.sidebar.meterHidden'

/** Account menu rows: one size for text and icon, and tall enough to hit without crowding. */
const MENU_ITEM = 'h-8 gap-2.5 px-2 text-[13px] [&_svg:not([class*=size-])]:size-[15px] *:[svg]:text-fg-mid'

function FolderInput({ value, onChange, onDone, onCancel }: { value: string; onChange: (v: string) => void; onDone: () => void; onCancel: () => void }) {
  const t = useT()
  return (
    <input autoFocus value={value} onChange={(e) => onChange(e.target.value)} placeholder={t('nav.folders.name', 'Folder name')}
      onBlur={onDone} onKeyDown={(e) => { if (e.key === 'Enter') onDone(); if (e.key === 'Escape') onCancel() }}
      className="w-full px-2 py-1.5 text-[13px] bg-panel border border-edge-strong rounded-md focus:outline-none" />
  )
}


type MeterBalance = {
  left: number; included: number; bonus: number; periodEnd?: string
  overage?: { limit: number; used: number }
}

/**
 * What the meter shows, in credits: what is left of the plan and the prepaid balance, or, once that
 * is gone and more is allowed, how far into the spending limit the month is.
 */
function meterOf(b: MeterBalance) {
  const limit = b.overage?.limit ?? 0
  if (b.left <= 0 && limit > 0) {
    const used = b.overage!.used
    return { past: true, value: used, total: limit, pct: Math.min(100, Math.round((used / limit) * 100)), low: used >= limit * 0.8 }
  }
  // The balance is already net of what it has paid for, so capacity is "allowance + balance left"
  // and the bar fills with how much of that is gone.
  const total = Math.max(1, b.included + b.bonus)
  return { past: false, value: b.left, total, pct: Math.min(100, Math.round(((total - b.left) / total) * 100)), low: b.left <= total * 0.2 }
}

const meterLabel = (b: MeterBalance, t: (k: string, f: string) => string) => {
  const m = meterOf(b)
  return (m.past ? t('nav.usagePast', '{n} past the plan') : t('nav.usageLeft', '{n} of usage left')).replace('{n}', usd(m.value))
}

/** The amount is the headline and the bar only says how much of the total it is. */
function UsageMeter({ balance, t }: { balance: MeterBalance; t: (k: string, f: string) => string }) {
  const { past, value, total, pct, low } = meterOf(balance)
  const resets = balance.periodEnd ? new Date(balance.periodEnd).toISOString().slice(5, 10).replace('-', '/') : ''
  return (
    <>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11.5px] text-fg-dim">{past ? t('nav.pastPlan', 'Past the plan') : t('nav.usageRemaining', 'Usage left')}</span>
        {resets && <span className="text-[10.5px] text-fg-dim tabular-nums">{resets} {t('nav.resets', 'reset')}</span>}
      </div>
      <div className="flex items-baseline gap-1.5 mt-1">
        <span className={`text-[22px] font-semibold tabular-nums leading-none ${low ? 'text-warn' : 'text-fg'}`}>{usd(value)}</span>
        <span className="text-[11.5px] text-fg-dim tabular-nums">/ {usd(total)}</span>
      </div>
      <div className="h-1 mt-2.5 rounded-full bg-panel-2 overflow-hidden">
        <div className={`h-full rounded-full transition-[width] duration-500 ${low ? 'bg-warn' : 'bg-fg'}`} style={{ width: `${pct}%` }} />
      </div>
    </>
  )
}

/** A coloured initial. The hue is a hash of the name, so a project keeps its colour for life. */
function Badge({ name }: { name: string }) {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 360
  return (
    <span className="size-5 shrink-0 grid place-items-center rounded-md text-[10.5px] font-semibold"
      style={{ background: `hsl(${h} 85% 94%)`, color: `hsl(${h} 60% 40%)` }}>
      {[...name][0]?.toUpperCase()}
    </span>
  )
}
