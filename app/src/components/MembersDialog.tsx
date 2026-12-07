import { useCallback, useEffect, useRef, useState } from 'react'
import { useServerFn } from '@tanstack/react-start'
import { KeyRound, Lock, Trash2 } from 'lucide-react'
import type { AccessMode, Member, Role } from '@lovbase/api'
import { addAppMember, appAccess, removeAppMember, setAppAccess, updateAppMember } from '../functions'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useT } from '../lib/i18n'
import { track } from '../lib/posthog'
import { useDialogs } from './Dialogs'

type Access = Awaited<ReturnType<typeof appAccess>>
type T = ReturnType<typeof useT>

const ROLES: Role[] = ['admin', 'editor', 'viewer']

function roleLabel(t: T, role: Role) {
  return role === 'admin' ? t('members.role.admin', 'Admin')
    : role === 'editor' ? t('members.role.editor', 'Editor') : t('members.role.viewer', 'Viewer')
}

function roleHint(t: T, role: Role) {
  return role === 'admin' ? t('members.role.admin.hint', 'Changes data and manages members')
    : role === 'editor' ? t('members.role.editor.hint', 'Views and changes data') : t('members.role.viewer.hint', 'Only views data')
}

/** Twelve characters from a set without look-alikes, for an owner who has no password in mind. */
function generatePassword() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789'
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => alphabet[b % alphabet.length]).join('')
}

const clean = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^LIMIT:/, '')

function RoleSelect({ value, onChange, label, disabled }: { value: Role; onChange: (role: Role) => void; label: string; disabled?: boolean }) {
  const t = useT()
  return (
    <Select value={value} disabled={disabled} onValueChange={(v) => { if (v) onChange(v as Role) }}>
      <SelectTrigger aria-label={label} className="w-28">
        <SelectValue>{(v) => roleLabel(t, v as Role)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {ROLES.map((r) => (
          <SelectItem key={r} value={r}>
            <span className="flex flex-col">
              <span>{roleLabel(t, r)}</span>
              <span className="text-[11.5px] text-fg-dim">{roleHint(t, r)}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * Who may use a project's published apps: anyone with the link, or only people signed in with an
 * account the owner made here. A change of access takes effect when the app is published again,
 * because what the published build carries is what decides it.
 */
export function MembersDialog({ projectId, open, onOpenChange, onAccessChange, onRepublish, needsMember }: {
  projectId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The access the published app should have now, so the caller can show it. */
  onAccessChange?: (mode: AccessMode) => void
  /** Present when the app is published: offered after a change of access. */
  onRepublish?: () => void
  /** Opened because publishing a members-only app with nobody able to sign in was refused. */
  needsMember?: boolean
}) {
  const t = useT()
  const dialogs = useDialogs()
  const load = useServerFn(appAccess)
  const setMode = useServerFn(setAppAccess)
  const add = useServerFn(addAppMember)
  const update = useServerFn(updateAppMember)
  const remove = useServerFn(removeAppMember)
  const [access, setAccess] = useState<Access | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [changed, setChanged] = useState<null | { rotated: boolean }>(null)
  const [username, setUsername] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<Role>('editor')
  const [created, setCreated] = useState<null | { username: string; password: string }>(null)

  // Held in a ref: callers pass an inline function, and a new one each render must not reload.
  const reportAccess = useRef(onAccessChange)
  useEffect(() => { reportAccess.current = onAccessChange }, [onAccessChange])

  const refresh = useCallback(async () => {
    const next = await load({ data: { projectId } })
    setAccess(next)
    reportAccess.current?.(next.mode)
  }, [load, projectId])

  useEffect(() => {
    if (!open) return
    setError(''); setChanged(null); setCreated(null)
    void refresh().catch((e) => setError(clean(e)))
  }, [open, refresh])

  async function run(action: () => Promise<unknown>) {
    setBusy(true); setError('')
    try { await action(); await refresh() } catch (e) { setError(clean(e)) } finally { setBusy(false) }
  }

  async function changeMode(mode: AccessMode) {
    if (!access || mode === access.mode) return
    await run(async () => {
      const r = await setMode({ data: { projectId, mode } })
      track('app_access_changed', { mode })
      setChanged({ rotated: r.tokenRotated })
    })
  }

  async function addMember(e: React.FormEvent) {
    e.preventDefault()
    const secret = password || generatePassword()
    await run(async () => {
      await add({ data: { projectId, username, name, password: secret, role } })
      track('app_member_added', { role })
      setCreated({ username: username.trim().toLowerCase(), password: secret })
      setUsername(''); setName(''); setPassword(''); setRole('editor')
    })
  }

  async function resetPassword(m: Member) {
    const next = await dialogs.prompt({
      title: t('members.reset.title', 'New password for {name}').replace('{name}', m.name || m.username),
      description: t('members.reset.desc', 'They are signed out everywhere and sign in again with this one. At least 8 characters.'),
      label: t('members.password', 'Password'),
      defaultValue: generatePassword(),
    })
    if (!next) return
    await run(async () => {
      await update({ data: { projectId, memberId: m.id, password: next } })
      setCreated({ username: m.username, password: next })
    })
  }

  async function removeMember(m: Member) {
    if (!(await dialogs.confirm({
      title: t('members.remove.title', 'Remove {name}?').replace('{name}', m.name || m.username),
      description: t('members.remove.desc', 'They are signed out at once and can no longer sign in. The data they entered stays.'),
      confirmLabel: t('members.remove', 'Remove'), destructive: true,
    }))) return
    await run(() => remove({ data: { projectId, memberId: m.id } }))
  }

  const full = !!access && access.limit !== null && access.members.length >= access.limit

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px] max-h-[calc(100vh-2rem)] overflow-y-auto p-6 gap-5">
        <DialogHeader>
          <DialogTitle>{t('members.title', 'Access and members')}</DialogTitle>
          <DialogDescription>
            {t('members.sub', 'Members sign in with an account you make here. They do not need a Lovbase account, and you are not charged per person.')}
          </DialogDescription>
        </DialogHeader>

        {!access && !error && <p className="text-[13px] text-fg-dim">{t('common.loading', 'Loading…')}</p>}

        {access && (
          <section className="space-y-2">
            <p className="text-[13px] font-medium">{t('members.access', 'Who can use the published app')}</p>
            <Select value={access.mode} disabled={busy} onValueChange={(v) => { if (v) void changeMode(v as AccessMode) }}>
              <SelectTrigger aria-label={t('members.access', 'Who can use the published app')} className="w-full">
                <SelectValue>{(v) => v === 'members'
                  ? t('members.mode.members', 'Only members who sign in')
                  : t('members.mode.public', 'Anyone with the link')}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="members" disabled={!access.supported}>{t('members.mode.members', 'Only members who sign in')}</SelectItem>
                <SelectItem value="public">{t('members.mode.public', 'Anyone with the link')}</SelectItem>
              </SelectContent>
            </Select>
            {!access.supported && (
              <p className="text-[12.5px] text-fg-dim">{t('members.unsupported', 'Apps made from this template cannot ask people to sign in yet; they stay public.')}</p>
            )}
            {access.mode === 'public' && access.supported && (
              <p className="text-[12.5px] text-fg-dim">{t('members.publicHint', 'Anyone who has the link can read and change the data. Choose members only for anything with customer or business data.')}</p>
            )}
            {changed && (
              <div className="rounded-lg bg-panel-2 px-3 py-2.5 text-[12.5px] leading-5 space-y-1">
                <p>{t('members.republish', 'This takes effect when you publish again.')}</p>
                {changed.rotated && <p className="text-fg-dim">{t('members.rotated', 'The workspace API token was replaced, so copies of the old public app stop working. Scripts or MCP clients using the old token need the new one.')}</p>}
                {onRepublish && (
                  <Button size="sm" className="mt-1" onClick={() => { onOpenChange(false); onRepublish() }}>
                    {t('members.republishNow', 'Publish again now')}
                  </Button>
                )}
              </div>
            )}
          </section>
        )}

        {access && access.mode === 'members' && (
          <section className="space-y-3">
            <div className="flex items-baseline justify-between gap-3">
              <p className="text-[13px] font-medium">{t('members.list', 'Members')}</p>
              <p className="text-[12px] text-fg-dim tabular-nums">
                {access.limit === null
                  ? t('members.count', '{n} members').replace('{n}', String(access.members.length))
                  : t('members.countOf', '{n} of {max} on the Free plan').replace('{n}', String(access.members.length)).replace('{max}', String(access.limit))}
              </p>
            </div>
            {needsMember && access.members.length === 0 && (
              <output className="block rounded-lg bg-panel-2 px-3 py-2.5 text-[12.5px]">
                {t('members.needsMember', 'Add at least one member before publishing, or nobody will be able to sign in. Add yourself as an admin first.')}
              </output>
            )}
            {access.members.length > 0 && (
              <ul className="divide-y divide-edge rounded-lg border border-edge">
                {access.members.map((m) => (
                  <li key={m.id} className="flex items-center gap-3 px-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="text-[13.5px] truncate">{m.name || m.username}</p>
                      <p className="text-[12px] text-fg-dim truncate">
                        {m.username}{m.lastLoginAt ? ` · ${t('members.lastLogin', 'last signed in')} ${m.lastLoginAt.slice(0, 10)}` : ''}
                      </p>
                    </div>
                    <RoleSelect value={m.role} disabled={busy} label={t('members.roleOf', 'Role of {name}').replace('{name}', m.username)}
                      onChange={(r) => void run(() => update({ data: { projectId, memberId: m.id, role: r } }))} />
                    <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={t('members.reset', 'Reset password')}
                      title={t('members.reset', 'Reset password')} onClick={() => void resetPassword(m)}>
                      <KeyRound />
                    </Button>
                    <Button variant="ghost" size="icon-sm" disabled={busy} aria-label={t('members.remove', 'Remove')}
                      title={t('members.remove', 'Remove')} onClick={() => void removeMember(m)}>
                      <Trash2 />
                    </Button>
                  </li>
                ))}
              </ul>
            )}

            {created && (
              <output className="block rounded-lg bg-panel-2 px-3 py-2.5 text-[12.5px] leading-5">
                <p>{t('members.created', 'Send these to them. The password is not shown again.')}</p>
                <p className="font-mono mt-1 select-all">{t('members.username', 'Username')}: {created.username} · {t('members.password', 'Password')}: {created.password}</p>
              </output>
            )}

            {full ? (
              <p className="text-[12.5px] text-fg-dim">{t('members.full', 'The Free plan has room for {max} members per app. Paid plans have no limit and are not priced per person.').replace('{max}', String(access.limit))}</p>
            ) : (
              <form onSubmit={addMember} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <Input required aria-label={t('members.username', 'Username')} placeholder={t('members.username', 'Username')}
                  autoComplete="off" maxLength={64} value={username} onChange={(e) => setUsername(e.target.value)} />
                <Input aria-label={t('members.name', 'Name (optional)')} placeholder={t('members.name', 'Name (optional)')}
                  maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
                <RoleSelect value={role} onChange={setRole} label={t('members.newRole', 'Role')} />
                <Input type="text" aria-label={t('members.password', 'Password')} autoComplete="new-password" minLength={8} maxLength={200}
                  placeholder={t('members.passwordHint', 'Password (leave empty to generate one)')} value={password}
                  onChange={(e) => setPassword(e.target.value)} className="sm:col-span-2" />
                <Button type="submit" disabled={busy || !username.trim()}>{t('members.add', 'Add member')}</Button>
              </form>
            )}
          </section>
        )}

        {access?.mode === 'members' && (
          <p className="flex items-center gap-1.5 text-[12px] text-fg-dim">
            <Lock className="size-3.5" /> {t('members.enforced', 'Roles are enforced on the server: a viewer cannot change data even by calling the API directly.')}
          </p>
        )}
        {error && <p role="alert" className="text-[13px] text-warn">{error}</p>}
      </DialogContent>
    </Dialog>
  )
}
