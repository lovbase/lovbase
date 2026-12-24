import type { Workspace } from '@lovbase/api'
import { UpgradeButton } from './UpgradeButton'
import { WorkspaceSwitcher } from './WorkspaceSwitcher'
import { Badge } from './Badge'
import { canUpgrade as canUpgradeOf, workspaceName } from '../lib/workspace'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { writeLayout } from '../lib/layout-prefs'
import { Avatar } from './Avatar'
import { useLayout } from '../lib/layout-context'
import { Link, useRouter } from '@tanstack/react-router'
import { usd } from '@lovbase/core/billing'
import { useServerFn } from '@tanstack/react-start'
import {
  ChevronDown, ChevronRight, ChevronsUpDown, Folder, FolderPlus, Home, LayoutGrid, LogOut, Menu, MoreHorizontal,
  PanelLeftClose, Search, ShieldCheck, Sparkles, Star, User, X, Zap,
} from 'lucide-react'
import { CommandPalette, type PaletteProject } from './CommandPalette'
import { FeedbackDialog } from './FeedbackDialog'
import { SettingsDialog, openSettings } from './SettingsDialog'
import { BuildNotifications } from './BuildNotifications'
import { MessageSquare } from 'lucide-react'
import { folderCreate, folderDelete, folderRename } from '../functions'
import { planOf } from '@lovbase/core/plans'
import { useT } from '../lib/i18n'
import { ROW_OFF, ROW_ON, SIDEBAR_ROW } from '../lib/sidebar-row'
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

/** Names a group of rows, and holds what adds to it. Every group starts the same distance below the last. */
function Heading({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="flex items-center justify-between h-7 pl-2.5 pr-1.5 mb-0.5 whitespace-nowrap">
      <p className="eyebrow">{text}</p>
      {children}
    </div>
  )
}

export function Sidebar({ user, workspaces, credits, projects, folders, used, limit, active, view = 'all', onProject = false, projectId, appId, chatOpen }: {
  user: { name: string; email: string; image?: string | null; isAdmin?: boolean; workspace: Workspace }
  workspaces: Workspace[]
  credits?: MeterBalance
  projects: SidebarProject[]
  folders: SidebarFolder[]
  used: number
  limit: number | null
  active: 'home' | 'projects' | 'settings' | 'admin'
  view?: View
  onProject?: boolean
  projectId?: string
  /** What the project page shows, so notifications do not repeat it. */
  appId?: string
  chatOpen?: boolean
}) {
  const { workspace } = user
  // The plan card is a nudge; someone who has read it can fold it to one line. Per browser only.
  const [meterHidden, setMeterHidden] = useState(false)
  useEffect(() => { try { setMeterHidden(localStorage.getItem(METER_KEY) === '1') } catch {} }, [])
  const setMeter = (hidden: boolean) => { setMeterHidden(hidden); try { localStorage.setItem(METER_KEY, hidden ? '1' : '0') } catch {} }
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const router = useRouter()
  const t = useT()
  // The sidebar renders on every signed-in page, so it is where the session becomes a person.
  useEffect(() => { identify({ id: user.email, email: user.email, plan: workspace.plan, isAdmin: user.isAdmin }) }, [user.email, workspace.plan])
  const planName = planOf(workspace.plan).name
  const canUpgrade = canUpgradeOf(workspace)
  // "3/10 projects", or just "3 projects" on a plan that does not count them.
  const usedOf = limit === null ? String(used) : `${used}/${limit}`
  const toPricing = () => void router.navigate({ to: '/pricing' })
  const createF = useServerFn(folderCreate)
  const renameF = useServerFn(folderRename)
  const deleteF = useServerFn(folderDelete)
  const layout = useLayout()
  const [pinned, setOpen] = useState(onProject ? layout.sidebarProject : layout.sidebar)
  // The home page becomes a project page in place while the project is created (ProjectStarting):
  // the same rail then moves to the width it has there, instead of jumping when the page changes.
  const context = useRef(onProject)
  useEffect(() => {
    if (context.current === onProject) return
    context.current = onProject
    setOpen(onProject ? layout.sidebarProject : layout.sidebar)
  }, [onProject, layout])
  const [projectsOpen, setProjectsOpen] = useState(true)
  // On a phone the rail cannot be a rail: at 375px it is the whole screen. Below `sm` it slides in
  // over the page instead, and this is the only state that says so — the collapsed/expanded cookie
  // stays the desktop's, so opening the drawer on a phone does not re-open the rail on a laptop.
  const [drawer, setDrawer] = useState(false)
  // The drawer is always full width, so it always has its labels.
  const open = pinned || drawer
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
  const recent = projects.slice(0, 6)
  // The project on screen is marked itself; the list it came from only stands in when it is not shown.
  const onRecent = recent.some((p) => p.id === projectId)
  // Alone in a workspace, "created by me" is "all projects" again.
  const showMine = workspace.members > 1 || (isProjects && view === 'mine')
  const rowCls = (on: boolean) => `group gap-2.5 pl-2.5 pr-2 ${SIDEBAR_ROW} ${on ? ROW_ON : ROW_OFF}`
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
  const planAction = canUpgrade
    ? <UpgradeButton workspace={workspace} source="sidebar" className="text-[12px] font-medium text-accent hover:text-accent-soft transition-colors cursor-pointer">{t('nav.upgradePlan', 'Upgrade plan')}</UpgradeButton>
    : <button onClick={() => openSettings('billing')} className="text-[12px] font-medium text-fg-mid hover:text-fg transition-colors cursor-pointer">{t('nav.usage', 'Usage')}</button>
  return (
    <>
    <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} projects={projects} isAdmin={!!user.isAdmin} ownerName={workspaceName(workspace, t)} />
    <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} projectId={projectId} />
    <SettingsDialog workspaceId={workspace.id} used={used} limit={limit} />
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
      // The rail clips what leaves it, so a focus ring has to be drawn inside its control.
      className={`shrink-0 h-screen sticky top-0 bg-ink [&_:focus-visible]:outline-[1.5px]! [&_:focus-visible]:outline-fg/50! [&_:focus-visible]:-outline-offset-[1.5px]! flex flex-col overflow-hidden transition-[width] ${EASE} ${open ? 'w-64' : 'w-13'}
                  max-sm:fixed max-sm:inset-y-0 max-sm:left-0 max-sm:z-50 max-sm:w-64! max-sm:border-r max-sm:border-edge
                  max-sm:transition-transform ${drawer ? 'max-sm:translate-x-0' : 'max-sm:-translate-x-full'}`}>
      {/* brand row: logo fixed at the left; in the collapsed state the logo is the expand control */}
      <div className="h-13 flex items-center pl-[15px] pr-2.5 shrink-0">
        <button onClick={toggle} disabled={open} title={open ? undefined : t('nav.expandSidebar', 'Expand sidebar (⌘B)')}
          className={`flex items-center rounded-lg ${open ? 'gap-[7px] cursor-default' : 'gap-0 cursor-pointer hover:bg-panel-2 -ml-1.5 p-1.5'}`}>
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

      <div className="px-2 pb-2 shrink-0"><WorkspaceSwitcher workspace={workspace} workspaces={workspaces} open={open} onProject={onProject} /></div>

      <nav className="px-2 space-y-px">
        <Row on={active === 'home'} icon={<Home className="size-4 shrink-0" />} text={t('nav.home', 'Home')} to="/home" />
        <Row on={false} icon={<Search className="size-4 shrink-0" />} text={t('nav.search', 'Search')} onClick={() => setPaletteOpen(true)}
          right={<kbd className="font-sans text-[11px] text-fg-dim">⌘K</kbd>} />
      </nav>

      <div className="px-2 pb-3 mt-3 space-y-px min-h-0 overflow-y-auto overflow-x-hidden">
        <Fold show={open}>
          <Heading text={t('nav.projects', 'Projects')}>
            <button onClick={() => setEditing({ id: 'new', name: '' })} title={t('nav.newFolder', 'New folder')} aria-label={t('nav.newFolder', 'New folder')}
              className="size-6 grid place-items-center rounded-md text-fg-dim hover:text-fg hover:bg-fg/5 transition-colors cursor-pointer"><FolderPlus className="size-3.5" /></button>
          </Heading>
        </Fold>
        <div>
        <div className={`${rowCls(isProjects && view === 'all' && !onRecent)} relative`}>
          <Link to="/projects" search={{}} className="absolute inset-0" aria-label={t('nav.allProjects', 'All projects')} />
          <LayoutGrid className="size-4 shrink-0 relative pointer-events-none" />
          <span className={`truncate relative pointer-events-none ${fade}`}>{t('nav.allProjects', 'All projects')}</span>
          <span className={`ml-auto flex items-center gap-1 relative ${fade}`}>
            {folders.length > 0 && (
              <button onClick={() => setProjectsOpen((o) => !o)} aria-expanded={projectsOpen} aria-label={t('nav.folders.toggle', 'Folders')}
                className="text-fg-dim hover:text-fg cursor-pointer p-0.5">
                {projectsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              </button>
            )}
          </span>
        </div>
        {/* Without folders there is no list, only the button in the heading that starts one. */}
        <Fold show={open && (editing?.id === 'new' || projectsOpen && folders.length > 0)}>
          <div className="ml-[18px] pl-2 border-l border-edge space-y-0.5 py-0.5">
            {folders.map((f) => editing?.id === f.id ? (
              <FolderInput key={f.id} value={editing.name} onChange={(name) => setEditing({ id: f.id, name })} onDone={commitEdit} onCancel={() => setEditing(null)} />
            ) : (
              <div key={f.id} className={`group/f flex items-center gap-2 rounded-[8px] text-[13px] whitespace-nowrap transition-colors ${view === `folder:${f.id}` ? ROW_ON : ROW_OFF}`}>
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
        </div>
        <Row on={isProjects && view === 'starred'} icon={<Star className="size-4 shrink-0" />} text={t('nav.starred', 'Starred')} to="/projects" search={{ view: 'starred' }} />
        {showMine && <Row on={isProjects && view === 'mine'} icon={<User className="size-4 shrink-0" />} text={t('nav.mine', 'Created by me')} to="/projects" search={{ view: 'mine' }} />}

        <Fold show={open && projects.length > 0}>
          <div className="pt-3">
            <Heading text={t('nav.recent', 'Recent')} />
            {/* Rows like the rest of the nav, so the one that is open is the one that stands out. The
                coloured initial is enough to find a project by eye; its hue is the name's. */}
            <div className="space-y-px">
              {recent.map((p) => {
                const name = p.name || t('builder.untitled', 'Untitled project')
                return (
                  <Link key={p.id} to="/projects/$projectId" params={{ projectId: p.id }}
                    aria-current={p.id === projectId ? 'page' : undefined}
                    className={`gap-2 px-2 ${SIDEBAR_ROW} ${p.id === projectId ? ROW_ON : ROW_OFF}`}>
                    <Badge name={name} />
                    <span className="truncate">{name}</span>
                  </Link>
                )
              })}
            </div>
          </div>
        </Fold>
      </div>

      <div className="mt-auto shrink-0 p-2 space-y-px">
        <BuildNotifications userKey={user.email} expanded={open} here={projectId ? { projectId, appId, chatOpen } : undefined} />
        <Row on={false} icon={<MessageSquare className="size-4 shrink-0" />} text={t('feedback.title', 'Feedback')} onClick={() => { setDrawer(false); setFeedbackOpen(true) }} />
        <Fold show={open && meterHidden}>
          <button onClick={() => setMeter(false)} title={t('nav.meterShow', 'Show plan and usage')}
            className={`w-full gap-2.5 px-2.5 cursor-pointer ${SIDEBAR_ROW} ${ROW_OFF}`}>
            <Sparkles className="size-4 shrink-0" />
            <span className="flex-1 text-left truncate">{credits ? meterLabel(credits, t) : `${planName} · ${usedOf} ${t('nav.projectsUnit', 'projects')}`}</span>
            <ChevronRight className="size-3.5 -rotate-90 text-fg-dim" />
          </button>
        </Fold>
        {/* Tinted, not raised: a white card here reads as a second selected row. */}
        <Fold show={open && !meterHidden}>
          <div className="group/meter relative my-1.5 rounded-[10px] bg-fg/[.04] px-2.5 py-2 whitespace-nowrap">
            <button onClick={() => setMeter(true)} aria-label={t('nav.meterHide', 'Hide')} title={t('nav.meterHide', 'Hide')}
              className="absolute top-1 right-1 size-5 grid place-items-center rounded-full border border-edge bg-panel text-fg-dim hover:text-fg shadow-sm opacity-0 group-hover/meter:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer">
              <X className="size-3" />
            </button>
            {credits ? <UsageMeter balance={credits} t={t} action={planAction} /> : (
              <div className="flex items-center gap-2">
                <span className="size-7 rounded-md bg-panel-2 text-fg grid place-items-center shrink-0"><Sparkles className="size-4" /></span>
                <div className="min-w-0 flex-1"><p className="text-[13px] font-medium leading-tight">{planName}</p><p className="text-[11.5px] text-fg-dim">{usedOf} {t('nav.projectsUnit', 'projects')}</p></div>
                {planAction}
              </div>
            )}
          </div>
        </Fold>
        <Fold show={!open}>
          <Tooltip>
            <TooltipTrigger render={<button aria-label={canUpgrade ? t('nav.upgradePlan', 'Upgrade plan') : t('nav.usage', 'Usage')} onClick={() => canUpgrade ? toPricing() : openSettings('billing')} className="h-[30px] w-9 grid place-items-center rounded-lg text-fg-mid hover:text-fg hover:bg-panel-2 cursor-pointer" />}><Sparkles className="size-4" /></TooltipTrigger>
            <TooltipContent side="right">{credits ? meterLabel(credits, t) : canUpgrade ? t('nav.upgradePlan', 'Upgrade plan') : t('nav.usage', 'Usage')}</TooltipContent>
          </Tooltip>
        </Fold>
        {/* account: at the foot, where a person looks for themselves rather than at the top of a nav */}
      <div>
        <DropdownMenu>
          <DropdownMenuTrigger render={<button title={open ? undefined : user.name || user.email} className={`w-full gap-2 px-2 cursor-pointer text-left data-popup-open:bg-fg/5 ${SIDEBAR_ROW} ${ROW_OFF}`} />}>
            <Avatar src={user.image} seed={user.email} name={user.name || user.email} size={20} className="rounded-full" />
            <span className={`flex-1 truncate ${fade}`}>{user.name || user.email}</span>
            <ChevronsUpDown className={`size-3.5 text-fg-dim shrink-0 ${fade}`} />
          </DropdownMenuTrigger>
          {/* As wide as the account row it opens from, so the two read as one control. */}
          <DropdownMenuContent side="top" align="start" sideOffset={6} className="w-(--anchor-width) min-w-60 p-1.5">
            <DropdownMenuGroup>
              <DropdownMenuLabel className="flex items-center gap-2.5 px-2 pt-1.5 pb-2 text-fg">
                <Avatar src={user.image} seed={user.email} name={user.name || user.email} size={28} className="rounded-md" />
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium truncate leading-tight">{user.name || user.email}</span>
                  {user.name && <span className="block text-[11.5px] text-fg-dim font-normal truncate leading-tight mt-0.5">{user.email}</span>}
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
              <DropdownMenuItem onClick={toPricing} className={MENU_ITEM} style={{ color: 'var(--t-accent)' }}>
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
  // The balance is already net of what it has paid for, so capacity is "allowance + balance left".
  // The bar shows what the number beside it says: what is left.
  const total = Math.max(0, b.included + b.bonus)
  return { past: false, value: b.left, total, pct: total ? Math.max(0, Math.min(100, Math.round((b.left / total) * 100))) : 0, low: b.left <= total * 0.2 }
}

const meterLabel = (b: MeterBalance, t: (k: string, f: string) => string) => {
  const m = meterOf(b)
  return (m.past ? t('nav.usagePast', '{n} past the plan') : t('nav.usageLeft', '{n} of usage left')).replace('{n}', usd(m.value))
}

/** The amount is the headline and the bar only says how much of the total it is. */
function UsageMeter({ balance, t, action }: { balance: MeterBalance; t: (k: string, f: string) => string; action: ReactNode }) {
  const { past, value, total, pct, low } = meterOf(balance)
  const resets = balance.periodEnd ? new Date(balance.periodEnd).toISOString().slice(5, 10).replace('-', '/') : ''
  return (
    <>
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="text-fg-mid">{past ? t('nav.pastPlan', 'Past the plan') : t('nav.usageRemaining', 'Usage left')}</span>
        <span className="text-fg-dim tabular-nums"><span className={`font-medium ${low ? 'text-warn' : 'text-fg'}`}>{usd(value)}</span> / {usd(total)}</span>
      </div>
      <div className="h-[3px] my-2 rounded-full bg-fg/10 overflow-hidden">
        <div className={`h-full rounded-full transition-[width] duration-500 ${low ? 'bg-warn' : 'bg-fg-mid'}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11.5px] text-fg-dim tabular-nums">{resets && `${resets} ${t('nav.resets', 'reset')}`}</span>
        {action}
      </div>
    </>
  )
}
