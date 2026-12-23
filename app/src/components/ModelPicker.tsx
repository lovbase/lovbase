import { useCallback, useEffect, useRef, useState } from 'react'
import { useServerFn } from '@tanstack/react-start'
import { useRouter } from '@tanstack/react-router'
import type { Computer } from '@lovbase/api'
import { ChevronDown, Cloud, Laptop, Lock, Plus, Settings2 } from 'lucide-react'
import { getComputers } from '../functions'
import { chooseComputer, chosenComputer } from '../lib/computer-choice'
import { useI18n } from '../lib/i18n'
import type { TierOption } from './Composer'
import { ComputersDialog } from './ComputersDialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from './ui/dropdown-menu'

const REFRESH_MS = 30_000

/** "0.2×", "1×", "3.5×": rounded up, so the badge never says a tier is cheaper than it is. */
const ratio = (r: number) => {
  const up = Math.ceil(Number((r * 10).toFixed(6))) / 10
  return `${Number.isInteger(up) ? up : up.toFixed(1)}×`
}

/** The user's computers and the one chosen, kept fresh while a choice depends on it. */
function useComputers() {
  const load = useServerFn(getComputers)
  const [computers, setComputers] = useState<Computer[] | null>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  const choose = useCallback((id: string | null) => { chooseComputer(id); setChosen(id) }, [])
  const refresh = useCallback(async () => {
    const next = await load()
    setComputers(next)
    // One disconnected elsewhere is no longer a choice.
    const current = chosenComputer()
    if (current && !next.some((c) => c.id === current)) choose(null)
    return next
  }, [load, choose])
  useEffect(() => {
    const saved = chosenComputer()
    setChosen(saved)
    if (saved) void refresh().catch(() => {})
  }, [refresh])
  useEffect(() => {
    if (!chosen) return
    const timer = setInterval(() => { if (!document.hidden) void refresh().catch(() => {}) }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [chosen, refresh])
  return { computers, chosen, choose, refresh }
}

function Dot({ online }: { online: boolean }) {
  return <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${online ? 'bg-emerald-500' : 'bg-fg-dim/40'}`} />
}

/** What answers the next message: a cloud model tier, or the AI on a computer of the user's own. */
export function ModelPicker({ options, value, onChange, size }: { options: TierOption[]; value: string; onChange: (t: string) => void; size: 'sm' | 'lg' }) {
  const { locale, t } = useI18n()
  const router = useRouter()
  const { computers, chosen, choose, refresh } = useComputers()
  const [managing, setManaging] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const tier = options.find((o) => o.tier === value && !o.locked) ?? options.find((o) => o.isDefault) ?? options[0]
  const computer = computers?.find((c) => c.id === chosen)
  const name = (o: TierOption) => (locale === 'en' ? o.label.en : o.label.zh)
  const cloud = tier ? name(tier) : t('composer.cloud', 'Cloud')
  const label = chosen ? computer?.name ?? t('composer.local', 'Local computer') : cloud
  const offline = !!computer && !computer.online

  // Once something is picked the next thing is to type, so focus goes to the message. Escape puts it
  // back on the button, and a touch screen is not made to bring its keyboard up. A pick reports no type.
  const afterClose = (by: string) => {
    if (by === 'keyboard' || window.matchMedia('(pointer: coarse)').matches) return true
    return trigger.current?.closest('form')?.querySelector<HTMLElement>('.ProseMirror') ?? true
  }

  return (
    <>
      <DropdownMenu onOpenChange={(open) => { if (open) void refresh().catch(() => {}) }}>
        <DropdownMenuTrigger ref={trigger}
          aria-label={`${t('composer.model', 'Answered by')}: ${label}${offline ? `, ${t('computers.offline', 'Offline')}` : ''}`}
          title={chosen ? undefined : tier && `${cloud} · ${tier.model}`}
          className={`${size === 'lg' ? 'h-9 px-3.5 text-[13px]' : 'h-7 px-2.5 text-[12px]'} min-w-0 rounded-full border border-edge text-fg-dim hover:text-fg hover:bg-panel-2 data-popup-open:bg-panel-2 data-popup-open:text-fg focus-visible:outline-offset-0 cursor-pointer inline-flex items-center gap-1.5`}>
          {chosen && <Laptop className="size-3.5 shrink-0" strokeWidth={1.75} />}
          <span className="max-w-40 truncate">{label}</span>
          {computer && <Dot online={computer.online} />}
          <ChevronDown className="size-3 shrink-0 opacity-60" strokeWidth={2} />
        </DropdownMenuTrigger>
        <DropdownMenuContent side={size === 'lg' ? 'bottom' : 'top'} sideOffset={6} className="w-72 rounded-xl p-1.5"
          finalFocus={afterClose}>
          <DropdownMenuRadioGroup value={chosen ? `computer:${chosen}` : `tier:${tier?.tier ?? ''}`}
            onValueChange={(next: string) => {
              if (next.startsWith('computer:')) { choose(next.slice('computer:'.length)); return }
              choose(null)
              if (next !== 'tier:') onChange(next.slice('tier:'.length))
            }}>
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('composer.cloud', 'Cloud')}</DropdownMenuLabel>
              {!options.length && <DropdownMenuRadioItem value="tier:" closeOnClick className="gap-2 py-1.5"><Cloud className="size-3.5 text-fg-dim" />{t('composer.cloud', 'Cloud')}</DropdownMenuRadioItem>}
              {options.map((o) => o.locked ? (
                // Above the plan: listed so the better model is visible, and a way to it rather than a pick.
                <DropdownMenuItem key={o.tier} data-upgrade-source="tier_picker" className="gap-2 py-1.5 text-fg-dim" onClick={() => void router.navigate({ to: '/pricing' })}>
                  <Lock className="size-3.5" strokeWidth={2} />
                  <span className="flex-1 text-[13px]">{name(o)}</span>
                  <span className="rounded border border-edge px-1.5 py-px text-[10.5px]">{t('composer.tierLocked', 'Pro')}</span>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuRadioItem key={o.tier} value={`tier:${o.tier}`} closeOnClick className="gap-2 py-1.5">
                  <Cloud className="size-3.5 text-fg-dim" strokeWidth={1.75} />
                  <span className="flex-1 truncate text-[13px]">{name(o)}</span>
                  {o.ratio != null && <span className="text-[11px] text-fg-dim tabular-nums" title={t('composer.ratio', 'Credits per message, relative to the default tier')}>{ratio(o.ratio)}</span>}
                  <span className="max-w-24 truncate font-mono text-[10.5px] text-fg-dim">{o.model}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('composer.local', 'Local computer')}</DropdownMenuLabel>
              {computers?.map((c) => (
                <DropdownMenuRadioItem key={c.id} value={`computer:${c.id}`} closeOnClick disabled={!c.online && c.id !== chosen} className="gap-2 py-1.5">
                  <Laptop className="size-3.5 text-fg-dim" strokeWidth={1.75} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px]">{c.name}</span>
                    <span className="block truncate text-[11px] text-fg-dim">{c.online ? t('composer.localHint', '{agent} · no usage').replace('{agent}', c.agent) : t('computers.offline', 'Offline')}</span>
                  </span>
                  <Dot online={c.online} />
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuRadioGroup>
          <DropdownMenuItem className="gap-2 py-1.5" onClick={() => setManaging(true)}>
            {computers?.length ? <Settings2 className="size-3.5 text-fg-dim" strokeWidth={1.75} /> : <Plus className="size-3.5 self-start mt-0.5 text-fg-dim" strokeWidth={1.75} />}
            <span className="min-w-0 flex-1">
              <span className="block text-[13px]">{computers?.length ? t('composer.manageLocal', 'Manage computers…') : t('composer.connectLocal', 'Connect a computer…')}</span>
              {!computers?.length && <span className="block text-[11px] text-fg-dim">{t('composer.connectLocalHint', 'Build with the Claude Code you already have')}</span>}
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {offline && <button type="button" onClick={() => setManaging(true)} className="truncate text-[11.5px] text-warn hover:underline underline-offset-4 cursor-pointer">{t('composer.reconnect', 'Offline · reconnect')}</button>}
      <ComputersDialog open={managing} onOpenChange={setManaging} computers={computers ?? []} refresh={refresh} onConnected={choose} />
    </>
  )
}
