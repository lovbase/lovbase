import { useState } from 'react'
import { Paperclip, Plus, Wand2 } from 'lucide-react'
import { useT } from '../lib/i18n'
import { useParams } from '@tanstack/react-router'
import { SkillsDialog } from './SkillsDialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu'

/**
 * The "+" on a composer opens attachments and skills.
 * The home page and the project chat share it so the two composers behave as one.
 */
export function PlusMenu({ onAttach, size = 'sm' }: { onAttach: () => void; size?: 'sm' | 'lg' }) {
  const t = useT()
  const [skillsOpen, setSkillsOpen] = useState(false)
  const { projectId } = useParams({ strict: false })
  return (
    <>
      <SkillsDialog open={skillsOpen} onOpenChange={setSkillsOpen} projectId={projectId} />
      <DropdownMenu>
        <DropdownMenuTrigger title={t('chat.plus.label', 'Attachments and skills')} aria-label={t('chat.plus.label', 'Attachments and skills')}
          className={`group/plus ${size === 'lg' ? 'size-9' : 'size-7'} grid shrink-0 place-items-center rounded-full border border-edge text-fg-dim hover:text-fg hover:bg-panel-2 data-popup-open:bg-panel-2 data-popup-open:text-fg focus-visible:outline-offset-0 cursor-pointer`}>
          <Plus className="size-4 transition-transform group-data-popup-open/plus:rotate-45" strokeWidth={1.75} />
        </DropdownMenuTrigger>
        <DropdownMenuContent side={size === 'lg' ? 'bottom' : 'top'} sideOffset={6} className="w-48 rounded-xl p-1.5">
          <DropdownMenuItem className="gap-2 py-1.5 text-[13px]" onClick={onAttach}>
            <Paperclip className="size-3.5 text-fg-dim" strokeWidth={1.75} /> {t('chat.plus.attach', 'Add attachment')}
          </DropdownMenuItem>
          <DropdownMenuItem className="gap-2 py-1.5 text-[13px]" onClick={() => setSkillsOpen(true)}>
            <Wand2 className="size-3.5 text-fg-dim" strokeWidth={1.75} /> {t('chat.plus.skills', 'Skills')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}
