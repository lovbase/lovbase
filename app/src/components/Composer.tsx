import { useEffect, useRef, useState } from 'react'
import type { ChatStatus, FileUIPart } from 'ai'
import { useT } from '../lib/i18n'
import { PromptInput, PromptInputBody, PromptInputProvider, PromptInputSubmit, usePromptInputAttachments } from './ai-elements/prompt-input'
import { PromptEditor } from './PromptEditor'
import { PlusMenu } from './PlusMenu'
import { ModelPicker } from './ModelPicker'

export type TierOption = { tier: string; label: { zh: string; en: string }; model: string; isDefault: boolean; ratio?: number; locked?: boolean }
export type ComposerMessage = { text: string; files: FileUIPart[] }

/**
 * The one composer. The home page and the project chat draw the same box with the same controls,
 * so what a person learns on one page is true on the other; only what happens on submit differs.
 */
export function Composer({ onSubmit, status = 'ready', onStop, tiers, tier, onTier, listFiles, placeholder, hint, size = 'sm', onActivity, submitDisabled = false, initialText }: {
  onSubmit: (msg: ComposerMessage) => void | Promise<void>
  status?: ChatStatus
  onStop?: () => void
  tiers: TierOption[]; tier: string; onTier: (t: string) => void
  listFiles: () => Promise<string[]>
  placeholder: string
  hint?: string
  /** `lg` is the home page: one box alone on a page wants more air than one under a transcript. */
  size?: 'sm' | 'lg'
  /** Actual text/attachment/history-edit changes; focus alone is intentionally excluded. */
  onActivity?: () => void
  /** Text the box opens with, e.g. what someone typed on the landing page before signing up. */
  initialText?: string
  /** Keep drafts editable while a previous turn safely finishes saving. */
  submitDisabled?: boolean
}) {
  const lg = size === 'lg'
  return (
    <div>
      <PromptInputProvider initialInput={initialText}>
        <PromptInput
          onSubmit={async (msg) => {
            if (submitDisabled) throw new Error('Task is finishing')
            if (!msg.text.trim() && msg.files.length === 0) return
            await onSubmit({ text: msg.text, files: msg.files })
          }}
          globalDrop multiple maxFiles={6} maxFileSize={8 * 1024 * 1024}
          accept="image/*,.csv,.tsv,.txt,.md,.json,.xml,.yaml,.yml,text/*,application/json"
          className={`bg-panel border-edge focus-within:border-edge-strong transition-colors ${lg
            ? 'rounded-[1.5rem] p-2 shadow-[0_1px_2px_rgb(0_0_0/.03),0_24px_48px_-24px_rgb(0_0_0/.18)]'
            : 'rounded-[1.375rem] shadow-[0_1px_2px_rgb(0_0_0/.03),0_12px_32px_-20px_rgb(0_0_0/.25)]'}`}
        >
          <div data-align="block-end" className="w-full flex flex-col">
            <PromptInputBody>
              <PromptEditor listFiles={listFiles} placeholder={placeholder} onActivity={onActivity} className={lg ? 'min-h-[4.5rem] text-[16px]' : undefined} />
            </PromptInputBody>
            <div className="flex items-center gap-1.5 px-2 pb-2">
              <AttachButton size={size} />
              <ModelPicker options={tiers} value={tier} onChange={onTier} size={size} />
              <div className="flex-1" />
              <PromptInputSubmit disabled={submitDisabled} status={submitDisabled ? 'ready' : status} className={lg ? 'rounded-full size-10' : 'rounded-full'} onStop={onStop} />
            </div>
          </div>
        </PromptInput>
      </PromptInputProvider>
      {hint && <p className="text-[10.5px] text-fg-dim mt-1.5 px-1 truncate">{hint}</p>}
    </div>
  )
}

/** The "+" menu, with "attach" wired to this composer's file dialog. */
function AttachButton({ size }: { size: 'sm' | 'lg' }) {
  const ctx = usePromptInputAttachments()
  // `lovbase:attach` opens the file dialog from outside the box ("Bring a spreadsheet"). It must be
  // dispatched from a click: browsers only open a file dialog on a user's action.
  const openRef = useRef(ctx.openFileDialog); openRef.current = ctx.openFileDialog
  useEffect(() => {
    const onAttach = () => openRef.current()
    window.addEventListener('lovbase:attach', onAttach)
    return () => window.removeEventListener('lovbase:attach', onAttach)
  }, [])
  return <PlusMenu size={size} onAttach={() => ctx.openFileDialog()} />
}

/**
 * The chosen model tier, remembered across pages and reloads. Both composers read and write the
 * same key, so a tier picked on the home page is the tier the project chat opens with.
 */
export function useTier(tiers: TierOption[]) {
  const [tier, setTier] = useState<string>(() => tiers.find((t) => t.isDefault)?.tier ?? 'standard')
  useEffect(() => {
    try {
      const saved = localStorage.getItem('lovbase:tier')
      // A tier the plan no longer allows (a lapsed subscription) is not restored.
      if (saved && tiers.some((t) => t.tier === saved && !t.locked)) setTier(saved)
      else setTier(tiers.find((t) => t.isDefault)?.tier ?? 'standard')
    } catch { /* private mode */ }
  }, [tiers])
  const pick = (t: string) => { setTier(t); try { localStorage.setItem('lovbase:tier', t) } catch { /* private mode */ } }
  return [tier, pick] as const
}

/** Composer hint text; the same line under both boxes. */
export function useComposerHint() {
  const t = useT()
  return t('chat.hint', 'Enter to send · Shift+Enter for a new line · drop an image or CSV')
}
