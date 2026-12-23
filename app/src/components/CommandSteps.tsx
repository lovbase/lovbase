import { useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import { useT } from '../lib/i18n'

/** A command to run elsewhere, with a button that copies it. */
export function CopyBlock({ text }: { text: string }) {
  const t = useT()
  const [status, setStatus] = useState<'idle' | 'copied' | 'error'>('idle')
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('copied')
    } catch {
      setStatus('error')
    }
  }
  return (
    <div className="relative rounded-xl border border-edge bg-panel-2">
      <button type="button" onClick={() => void copy()}
        className="absolute right-3 top-3 flex items-center gap-1.5 rounded-md border border-edge bg-panel px-2 py-1 text-xs hover:bg-ink cursor-pointer">
        {status === 'copied' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        {status === 'copied' ? t('command.copied', 'Copied') : t('command.copy', 'Copy')}
      </button>
      <pre className="whitespace-pre-wrap break-all p-4 pt-13 font-mono text-[12px] leading-5"><code>{text}</code></pre>
      <output className={status === 'error' ? 'block px-5 pb-3 text-warn text-xs' : 'sr-only'}>
        {status === 'error' ? t('command.copyError', 'Could not copy. Select and copy the text manually.')
          : status === 'copied' ? t('command.copied', 'Copied') : ''}
      </output>
    </div>
  )
}

/** One numbered instruction. */
export function Step({ number, children }: { number: number; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3 sm:gap-4">
      <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-panel-2 font-semibold text-sm">{number}</span>
      <div className="min-w-0 flex-1 space-y-3 leading-7">{children}</div>
    </div>
  )
}
