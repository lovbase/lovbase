import { useEffect, useRef, useState } from 'react'
import { useServerFn } from '@tanstack/react-start'
import type { Computer } from '@lovbase/api'
import { CircleCheck, Laptop } from 'lucide-react'
import { createComputerCode, disconnectComputer } from '../functions'
import { useT } from '../lib/i18n'
import { CopyBlock, Step } from './CommandSteps'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { Loading } from './ui/loading'
import { Spinner } from './ui/spinner'

const POLL_MS = 2_000
/** A code lasts ten minutes; the command on screen is replaced before it stops working. */
const RENEW_MS = 9 * 60_000

/** Connects one of the user's computers with a single command, and lists the ones connected. */
export function ComputersDialog({ open, onOpenChange, computers, refresh, onConnected }: {
  open: boolean; onOpenChange: (open: boolean) => void
  computers: Computer[]; refresh: () => Promise<Computer[]>; onConnected: (id: string) => void
}) {
  const t = useT()
  const createCode = useServerFn(createComputerCode), disconnect = useServerFn(disconnectComputer)
  const [command, setCommand] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [connected, setConnected] = useState<Computer | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const latest = useRef({ refresh, onConnected }); latest.current = { refresh, onConnected }

  useEffect(() => {
    if (!open) return
    let gone = false
    setCommand(''); setError('')
    const renew = () => createCode().then((r) => { if (!gone) setCommand(r.command) }, (e) => { if (!gone) setError(e instanceof Error ? e.message : String(e)) })
    void renew()
    const timer = setInterval(() => void renew(), RENEW_MS)
    return () => { gone = true; clearInterval(timer) }
  }, [open, attempt, createCode])

  // Connected is a computer that was not online when the dialog opened and now is.
  useEffect(() => {
    if (!open) return
    setConnected(null)
    let gone = false, before: Set<string> | null = null, timer: ReturnType<typeof setTimeout>
    const look = async () => {
      try {
        const online = (await latest.current.refresh()).filter((c) => c.online)
        if (gone) return
        const arrived = before && online.find((c) => !before!.has(c.id))
        before = new Set(online.map((c) => c.id))
        if (arrived) { setConnected(arrived); latest.current.onConnected(arrived.id) }
      } catch { /* the next look may do better */ }
      if (!gone) timer = setTimeout(() => void look(), POLL_MS)
    }
    void look()
    return () => { gone = true; clearTimeout(timer) }
  }, [open])

  async function remove(id: string) {
    setRemoving(id); setError('')
    try {
      await disconnect({ data: { id } })
      await refresh()
      if (connected?.id === id) setConnected(null)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setRemoving(null) }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto bg-panel p-6 text-fg sm:max-w-xl">
        <div className="space-y-2 pr-8">
          <DialogTitle>{t('computers.title', 'Build on your computer')}</DialogTitle>
          <DialogDescription className="leading-relaxed text-fg-dim">{t('computers.intro', 'Claude Code on your computer writes, checks and builds your apps there, with your own Claude account and none of your Lovbase usage. The database, the preview and published apps stay in Lovbase.')}</DialogDescription>
        </div>

        {computers.length > 0 && (
          <ul className="divide-y divide-edge rounded-xl border border-edge">
            {computers.map((c) => (
              <li key={c.id} className="flex items-center gap-3 px-4 py-3">
                <Laptop className="size-4 shrink-0 text-fg-dim" strokeWidth={1.75} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium">{c.name}</p>
                  <p className="truncate text-xs text-fg-dim">{c.online ? t('computers.online', 'Online') : t('computers.offline', 'Offline')} · {c.agent}</p>
                </div>
                <Button variant="ghost" size="sm" disabled={removing !== null} aria-label={`${t('computers.disconnect', 'Disconnect')} ${c.name}`} onClick={() => void remove(c.id)}>
                  {removing === c.id && <Spinner className="size-3.5" />}{t('computers.disconnect', 'Disconnect')}
                </Button>
              </li>
            ))}
          </ul>
        )}

        {connected ? (
          <div className="flex items-center gap-3 rounded-xl bg-panel-2 px-4 py-3">
            <CircleCheck className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <p className="min-w-0 flex-1 text-[13px]">{t('computers.connected', '{name} is connected and will answer your next message.').replace('{name}', connected.name)}</p>
            <Button size="sm" onClick={() => onOpenChange(false)}>{t('computers.done', 'Done')}</Button>
          </div>
        ) : (
          <div className="min-w-0 space-y-4 text-[13px]">
            <Step number={1}><p>{t('computers.step1', 'You need a Mac or Linux computer with Node.js 22.12 or newer, and Claude Code installed and signed in.')}</p></Step>
            <Step number={2}>
              <p>{t('computers.step2', 'Run this in its terminal within ten minutes. The first time, it also downloads the sandbox.')}</p>
              {command ? <CopyBlock text={command} /> : !error && <Loading size={24} className="h-24 rounded-xl bg-panel-2 py-0" />}
            </Step>
            <Step number={3}><p>{t('computers.step3', 'Keep the terminal open while you build. If you close it, run the same command there to come back online.')}</p></Step>
            {command && <output className="flex items-center gap-2 text-xs text-fg-dim"><Spinner className="size-3.5" />{t('computers.waiting', 'Waiting for your computer…')}</output>}
          </div>
        )}
        {error && <p role="alert" className="flex items-center gap-2 text-[13px] text-warn">{error}<Button variant="ghost" size="sm" onClick={() => setAttempt((n) => n + 1)}>{t('computers.retry', 'Try again')}</Button></p>}
        <p className="border-t border-edge pt-4 text-xs leading-relaxed text-fg-dim">{t('computers.safety', 'Your apps are kept in ~/.lovbase/projects. Commands run there in a sandbox: they cannot read or change anything else in your home folder, and can only download packages and components.')}</p>
      </DialogContent>
    </Dialog>
  )
}
