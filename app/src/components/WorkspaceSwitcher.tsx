import { useState } from 'react'
import { useRouter } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { Check, ChevronsUpDown, Plus, Settings2 } from 'lucide-react'
import type { Workspace } from '@lovbase/api'
import { planOf } from '@lovbase/core/plans'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { createWorkspace, switchWorkspace } from '../functions'
import { useT } from '../lib/i18n'
import { track } from '../lib/posthog'
import { workspaceName } from '../lib/workspace'
import { Badge } from './Badge'
import { useDialogs } from './Dialogs'
import { openSettings } from './SettingsDialog'

/** Which workspace this is, and the way to another. Everything below it in the sidebar is that workspace's. */
export function WorkspaceSwitcher({ workspace, workspaces, open, onProject }: {
  workspace: Workspace; workspaces: Workspace[]; open: boolean; onProject: boolean
}) {
  const t = useT()
  const dialogs = useDialogs()
  const router = useRouter()
  const choose = useServerFn(switchWorkspace)
  const create = useServerFn(createWorkspace)
  const [busy, setBusy] = useState(false)
  const name = workspaceName(workspace, t)
  const about = (w: Workspace) => `${planOf(w.plan).name} · ${memberCount(w.members, t)}`

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    try {
      await action()
      // A project page belongs to the workspace being left.
      if (onProject) await router.navigate({ to: '/home' })
      await router.invalidate()
    } catch (e) {
      void dialogs.alert({ title: t('dialog.error', 'Something went wrong'), description: (e instanceof Error ? e.message : String(e)).replace(/^LIMIT:/, '') })
    } finally { setBusy(false) }
  }

  async function add() {
    const answer = await dialogs.prompt({
      title: t('workspace.create', 'New workspace'),
      description: t('workspace.createHint', 'For a team or a client. It has its own projects, members and bill, and starts with a Pro subscription.'),
      label: t('workspace.name', 'Name'), confirmLabel: t('workspace.createConfirm', 'Create'),
    })
    if (!answer?.trim()) return
    await run(async () => { await create({ data: { name: answer.trim().slice(0, 60) } }); track('workspace_created', {}) })
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger disabled={busy} render={<button title={open ? undefined : name} aria-label={t('workspace.switch', 'Workspace: {name}').replace('{name}', name)}
        className={`h-11 flex items-center rounded-[10px] transition-colors cursor-pointer text-left overflow-hidden whitespace-nowrap disabled:opacity-60 hover:bg-fg/5 data-popup-open:bg-fg/5 ${open ? 'w-full gap-2 pl-1.5 pr-2' : 'w-10 mx-auto justify-center'}`} />}>
        <Badge name={name} size="lg" />
        <span className={`flex-1 min-w-0 ${open ? '' : 'hidden'}`}>
          <span className="block text-[13px] font-medium truncate leading-tight">{name}</span>
          <span className="block text-[11px] text-fg-dim leading-tight mt-0.5">{about(workspace)}</span>
        </span>
        <ChevronsUpDown className={`size-4 text-fg-dim shrink-0 ${open ? '' : 'hidden'}`} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={4} className="w-(--anchor-width) min-w-60 p-1.5">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="px-2 pt-1 pb-1.5 text-[11.5px] font-normal text-fg-dim">{t('workspace.list', 'Workspaces')}</DropdownMenuLabel>
          {workspaces.map((w) => (
            <DropdownMenuItem key={w.id} aria-current={w.id === workspace.id || undefined} className="h-11 gap-2.5 px-2"
              onClick={() => { if (w.id !== workspace.id) void run(() => choose({ data: { workspaceId: w.id } })) }}>
              <Badge name={workspaceName(w, t)} size="lg" />
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] truncate leading-tight">{workspaceName(w, t)}</span>
                <span className="block text-[11px] text-fg-dim leading-tight mt-0.5">{about(w)}</span>
              </span>
              {w.id === workspace.id && <Check className="size-4 shrink-0" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator className="my-1" />
        <DropdownMenuItem className="h-8 gap-2.5 px-2 text-[13px]" onClick={() => openSettings('workspace')}><Settings2 /> {t('workspace.manage', 'Members and settings')}</DropdownMenuItem>
        <DropdownMenuItem className="h-8 gap-2.5 px-2 text-[13px]" onClick={() => void add()}><Plus /> {t('workspace.create', 'New workspace')}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export const memberCount = (n: number, t: (key: string, fallback: string) => string) =>
  n === 1 ? t('workspace.oneMember', '1 member') : t('workspace.members', '{n} members').replace('{n}', String(n))
