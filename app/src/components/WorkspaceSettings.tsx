import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useRouter } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { Check, Copy } from 'lucide-react'
import type { Workspace, WorkspaceMember, WorkspaceRole } from '@lovbase/api'
import { usd } from '@lovbase/core/billing'
import { planOf } from '@lovbase/core/plans'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  createWorkspaceInvite, deleteWorkspace, removeWorkspaceMember, renameWorkspace, revokeWorkspaceInvite, setMemberRole, workspaceMembers,
} from '../functions'
import { useT } from '../lib/i18n'
import { track } from '../lib/posthog'
import { canUpgrade, workspaceName } from '../lib/workspace'
import { Avatar } from './Avatar'
import { useDialogs } from './Dialogs'
import { Group, Item } from './settings-rows'
import { UpgradeButton } from './UpgradeButton'

type T = ReturnType<typeof useT>
const roleName = (role: WorkspaceRole, t: T) => (role === 'owner' ? t('workspace.role.owner', 'Owner') : t('workspace.role.member', 'Member'))
const said = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^LIMIT:/, '')

/** The workspace itself: its name, who is in it, and the link that lets more people in. */
export function WorkspacePanel({ workspace, model, used, limit, close }: {
  workspace: Workspace; model: string; used: number; limit: number | null; close: () => void
}) {
  const t = useT()
  const dialogs = useDialogs()
  const router = useRouter()
  const load = useServerFn(workspaceMembers)
  const rename = useServerFn(renameWorkspace)
  const setRole = useServerFn(setMemberRole)
  const removeMember = useServerFn(removeWorkspaceMember)
  const invite = useServerFn(createWorkspaceInvite)
  const revoke = useServerFn(revokeWorkspaceInvite)
  const destroy = useServerFn(deleteWorkspace)
  const [people, setPeople] = useState<Awaited<ReturnType<typeof workspaceMembers>> | null>(null)
  const [name, setName] = useState(workspace.name)
  const [link, setLink] = useState('')
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const workspaceId = workspace.id
  const owner = workspace.role === 'owner'
  const title = workspaceName(workspace, t)

  const refresh = useCallback(async () => setPeople(await load({ data: { workspaceId } })), [load, workspaceId])
  useEffect(() => { void refresh().catch((e) => setError(said(e))) }, [refresh])

  async function run(action: () => Promise<unknown>) {
    setBusy(true); setError('')
    try { await action() } catch (e) { setError(said(e)) } finally { setBusy(false) }
  }

  const saveName = (e: FormEvent) => {
    e.preventDefault()
    void run(async () => { await rename({ data: { workspaceId, name } }); await router.invalidate() })
  }

  const makeLink = () => run(async () => {
    setLink((await invite({ data: { workspaceId } })).url)
    track('workspace_invite_created', {})
    await refresh()
  })

  async function copy() {
    try { await navigator.clipboard.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* The field is there to copy by hand. */ }
  }

  /** The page is about a workspace this person is no longer in, so it starts over from home. */
  const left = async () => { close(); await router.navigate({ to: '/home' }); await router.invalidate() }

  async function remove(m: WorkspaceMember) {
    const self = m.userId === people?.me
    const who = m.name || m.email
    if (!await dialogs.confirm(self ? {
      title: t('workspace.leaveTitle', 'Leave {name}?').replace('{name}', title),
      description: t('workspace.leaveDesc', 'You lose access to its projects. What you built stays with the workspace.'),
      confirmLabel: t('workspace.leave', 'Leave'), destructive: true,
    } : {
      title: t('members.remove.title', 'Remove {name}?').replace('{name}', who),
      description: t('workspace.removeDesc', 'They lose access to its projects at once. What they built stays. The current invitation link stops working.'),
      confirmLabel: t('members.remove', 'Remove'), destructive: true,
    })) return
    await run(async () => {
      await removeMember({ data: { workspaceId, userId: m.userId } })
      if (self) return left()
      setLink('')
      await Promise.all([refresh(), router.invalidate()])
    })
  }

  async function drop() {
    if (!await dialogs.confirm({
      title: t('workspace.deleteTitle', 'Delete {name}?').replace('{name}', title),
      description: t('workspace.deleteDesc', 'Its members lose access. Delete its projects and cancel its subscription first.'),
      confirmLabel: t('projects.delete', 'Delete'), destructive: true,
    })) return
    await run(async () => { await destroy({ data: { workspaceId } }); await left() })
  }

  return (
    <>
      {error && <p role="alert" className="mb-6 rounded-lg bg-panel-2 px-3 py-2.5 text-[13px] text-warn">{error}</p>}
      <Group title={t('workspace.general', 'General')}>
        <Item title={owner ? <label htmlFor="workspace-name">{t('workspace.name', 'Name')}</label> : t('workspace.name', 'Name')}>
          {owner ? (
            <form onSubmit={saveName} className="flex gap-2">
              <Input id="workspace-name" className="w-44 sm:w-56" required maxLength={60} value={name} placeholder={title} onChange={(e) => setName(e.target.value)} />
              <Button type="submit" variant="outline" disabled={busy || !name.trim() || name.trim() === workspace.name}>{t('common.save', 'Save')}</Button>
            </form>
          ) : title}
        </Item>
        <Item title={t('account.plan', 'Plan')}>{planOf(workspace.plan).name}</Item>
        <Item title={limit === null ? t('nav.projects', 'Projects') : t('account.projectQuota', 'Project quota')}><span className="tabular-nums">{limit === null ? used : `${used} / ${limit}`}</span></Item>
        <Item title={t('account.model', 'Current model')}><span className="font-mono text-[13px]">{model || t('account.notConfigured', 'Not configured')}</span></Item>
      </Group>

      <Group title={t('members.list', 'Members')}>
        {!people && !error && <p className="py-4 text-[13px] text-fg-dim">{t('common.loading', 'Loading…')}</p>}
        {people?.members.map((m) => {
          const who = m.name || m.email
          const self = m.userId === people.me
          // Whose personal workspace it is, or its only owner, cannot leave it or stop owning it.
          const fixed = m.userId === workspaceId || (m.role === 'owner' && people.members.filter((x) => x.role === 'owner').length === 1)
          return (
            <div key={m.userId} className="flex items-center gap-x-3 gap-y-2 py-3 max-sm:flex-wrap">
              <Avatar src={m.image} seed={m.email} name={who} size={28} />
              <div className="min-w-0 flex-1 max-sm:basis-[calc(100%-2.5rem)]">
                <p className="text-[14px] truncate">{who}{self && <span className="text-fg-dim"> · {t('workspace.you', 'you')}</span>}</p>
                <p className="text-[13px] text-fg-dim truncate">{m.email}{owner && <span className="tabular-nums"> · {t('workspace.spent', '{n} in 30 days').replace('{n}', usd(m.credits30d))}</span>}</p>
              </div>
              {owner && !fixed ? (
                <Select value={m.role} disabled={busy} onValueChange={(role) => {
                  if (role && role !== m.role) void run(async () => { await setRole({ data: { workspaceId, userId: m.userId, role: role as WorkspaceRole } }); await Promise.all([refresh(), router.invalidate()]) })
                }}>
                  <SelectTrigger aria-label={t('members.roleOf', 'Role of {name}').replace('{name}', who)} className="w-28 max-sm:ml-10"><SelectValue>{(v) => roleName(v as WorkspaceRole, t)}</SelectValue></SelectTrigger>
                  <SelectContent>{(['owner', 'member'] as const).map((r) => <SelectItem key={r} value={r}>{roleName(r, t)}</SelectItem>)}</SelectContent>
                </Select>
              ) : <span className="text-[13px] text-fg-mid max-sm:ml-10">{roleName(m.role, t)}</span>}
              {!fixed && (owner || self) && (
                <Button variant="ghost" size="sm" className="w-20" disabled={busy} onClick={() => void remove(m)}>{self ? t('workspace.leave', 'Leave') : t('members.remove', 'Remove')}</Button>
              )}
            </div>
          )
        })}
        <p className="py-3 text-[13px] leading-5 text-fg-dim">{t('workspace.rolesNote', 'Members build and publish. Owners also manage billing and members, and delete projects. Everyone shares the workspace’s usage; there is no charge per person.')}</p>
      </Group>

      {owner && <Group title={t('workspace.invite', 'Invite people')}>
        {workspace.plan === 'free' ? (
          <Item title={t('workspace.inviteNeedsPro', 'Working together needs Pro')} hint={t('workspace.inviteNeedsProHint', 'One price for the workspace, however many people are in it.')}>
            {canUpgrade(workspace) && <UpgradeButton workspace={workspace} source="workspace_invite" className="inline-flex items-center h-8 px-3.5 rounded-lg bg-accent text-on-accent text-[13px] font-medium">{t('nav.upgradePlan', 'Upgrade plan')}</UpgradeButton>}
          </Item>
        ) : <>
          <Item title={t('workspace.link', 'Invitation link')} hint={people?.invite
            ? t('workspace.linkActive', 'Anyone who opens it can join as a member, until {date}. A new link ends the old one.').replace('{date}', people.invite.expiresAt.slice(0, 10))
            : t('workspace.linkNone', 'Send it to the people you want here. It works for 7 days.')}>
            <span className="flex gap-2">
              {people?.invite && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(async () => { await revoke({ data: { workspaceId } }); setLink(''); await refresh() })}>{t('workspace.linkEnd', 'Turn off')}</Button>}
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void makeLink()}>{people?.invite ? t('workspace.linkNew', 'New link') : t('workspace.linkMake', 'Create link')}</Button>
            </span>
          </Item>
          {link && <div className="py-3.5 space-y-2">
            <div className="flex gap-2">
              <Input readOnly value={link} aria-label={t('workspace.link', 'Invitation link')} onFocus={(e) => e.target.select()} className="font-mono text-[12.5px]" />
              <Button onClick={() => void copy()}>{copied ? <Check /> : <Copy />}{copied ? t('common.copied', 'Copied') : t('common.copy', 'Copy')}</Button>
            </div>
            <p className="text-[13px] text-fg-dim">{t('workspace.linkOnce', 'Copy it now: it is not shown again.')}</p>
          </div>}
        </>}
      </Group>}

      {owner && !workspace.personal && <Group title={t('workspace.delete', 'Delete workspace')}>
        <Item title={t('workspace.deleteDesc', 'Its members lose access. Delete its projects and cancel its subscription first.')}>
          <Button variant="destructive" size="sm" disabled={busy} onClick={() => void drop()}>{t('projects.delete', 'Delete')}</Button>
        </Item>
      </Group>}
    </>
  )
}
