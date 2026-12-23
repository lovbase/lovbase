import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { useRouter } from '@tanstack/react-router'
import { useServerFn } from '@tanstack/react-start'
import { CURRENCIES, OTHER_TEAM, teamChoices, teamKindById, type TeamId, type TeamProfile } from '@lovbase/core/teams'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { getTeam, saveTeam } from '../functions'
import { useI18n } from '../lib/i18n'
import { Group, Item } from './settings-rows'
import { Loading, LoadFailed } from './ui/loading'

const NONE = 'none'

/** What the agent should know about the team. Nothing here is required. */
export function TeamPanel({ workspaceId }: { workspaceId: string }) {
  const { locale, t } = useI18n()
  const router = useRouter()
  const load = useServerFn(getTeam)
  const save = useServerFn(saveTeam)
  const [team, setTeam] = useState<TeamProfile | null>(null)
  // The choice on the server, so trying another one does not make it disappear from the list.
  const [saved, setSaved] = useState<TeamId | null>(null)
  const [state, setState] = useState<'idle' | 'busy' | 'saved' | 'error'>('idle')
  const start = useCallback(() => {
    setState('idle')
    load({ data: { workspaceId } }).then((next) => { setTeam(next); setSaved(next.kind) }).catch(() => setState('error'))
  }, [load, workspaceId])
  useEffect(() => { start() }, [start])

  const change = (patch: Partial<TeamProfile>) => { setTeam((prev) => prev && { ...prev, ...patch }); setState('idle') }
  const kindName = (id: string) => (id === NONE ? t('team.unset', 'Not set')
    : id === OTHER_TEAM ? t('team.other', 'Something else') : teamKindById(id)?.name[locale] ?? id)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!team || state === 'busy') return
    setState('busy')
    try {
      const next = await save({ data: { workspaceId, ...team } })
      setTeam(next)
      setSaved(next.kind)
      setState('saved')
      void router.invalidate()
    } catch { setState('error') }
  }

  if (!team) return state === 'error' ? <LoadFailed cover onRetry={start} /> : <Loading cover />
  return (
    <form onSubmit={submit}>
      <Group title={t('team.about.title', 'About your team')}>
        <Item title={<label htmlFor="team-name">{t('team.name', 'Team or company name')}</label>}>
          <Input id="team-name" className="w-60" maxLength={80} value={team.name} onChange={(e) => change({ name: e.target.value })} />
        </Item>
        <Item title={t('team.kind', 'Kind of team')} hint={t('team.kind.hint', 'Decides which starting points we suggest.')}>
          <Select value={team.kind ?? NONE} onValueChange={(v) => { if (v) change({ kind: v === NONE ? null : v as TeamId }) }}>
            <SelectTrigger aria-label={t('team.kind', 'Kind of team')} className="w-60"><SelectValue>{(v) => kindName(String(v))}</SelectValue></SelectTrigger>
            <SelectContent>{[NONE, ...teamChoices(saved)].map((id) => <SelectItem key={id} value={id}>{kindName(id)}</SelectItem>)}</SelectContent>
          </Select>
        </Item>
        <Item title={t('team.currency', 'Currency')} hint={t('team.currency.hint', 'Used for amounts in the apps you build.')}>
          <Select value={team.currency ?? NONE} onValueChange={(v) => { if (v) change({ currency: v === NONE ? null : v as TeamProfile['currency'] }) }}>
            <SelectTrigger aria-label={t('team.currency', 'Currency')} className="w-60"><SelectValue>{(v) => (v === NONE ? t('team.unset', 'Not set') : String(v))}</SelectValue></SelectTrigger>
            <SelectContent>{[NONE, ...CURRENCIES].map((c) => <SelectItem key={c} value={c}>{c === NONE ? t('team.unset', 'Not set') : c}</SelectItem>)}</SelectContent>
          </Select>
        </Item>
        <div className="py-4">
          <label htmlFor="team-about" className="text-[14px] text-fg">{t('team.what', 'What you do')}</label>
          <Textarea id="team-about" className="mt-2" maxLength={500} value={team.about} onChange={(e) => change({ about: e.target.value })}
            placeholder={t('team.what.placeholder', 'Four of us sell refurbished cameras online and repair them in our own workshop.')} />
          <p className="text-[13px] text-fg-dim mt-2">{t('team.what.hint', 'The agent reads this in every project, so you do not have to explain it again.')}</p>
        </div>
      </Group>
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={state === 'busy'}>{t('common.save', 'Save')}</Button>
        <output className={`text-[13px] ${state === 'error' ? 'text-destructive' : 'text-fg-dim'}`}>
          {state === 'saved' ? t('team.saved', 'Saved') : state === 'error' ? t('dialog.error', 'Something went wrong') : ''}
        </output>
      </div>
    </form>
  )
}
