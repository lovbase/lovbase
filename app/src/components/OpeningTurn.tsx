import type { FileUIPart } from 'ai'
import { Attachment, AttachmentPreview, Attachments } from './ai-elements/attachments'
import { LiveLine } from './LiveLine'

/**
 * A turn that is on its way but not in the transcript yet: the message, and a clock under it.
 *
 * Drawn first by the page that stands in while the project is created (ProjectStarting), then by the
 * chat itself until `useChat` holds the message. The classes are what the chat's own user message
 * resolves to, so neither handover moves anything on screen. It does not import that message: it
 * brings the Markdown renderer with it, which the home page has no use for.
 */
export function OpeningTurn({ text, files, status, since }: { text: string; files: FileUIPart[]; status: string; since?: number }) {
  return (
    <>
      <div className="flex w-full max-w-[88%] flex-col gap-1 ml-auto justify-end">
        <div className="flex w-fit min-w-0 max-w-full flex-col gap-2 overflow-hidden text-sm leading-relaxed ml-auto rounded-[1.25rem] bg-panel px-4 py-2 text-foreground dark:bg-panel-2">
          {text && <div className="whitespace-pre-wrap">{text}</div>}
          {files.map((file, i) => (
            <Attachments key={i} variant="inline">
              <Attachment data={{ ...file, id: `opening-${i}` }}><AttachmentPreview /></Attachment>
            </Attachments>
          ))}
        </div>
      </div>
      <div className="flex w-full flex-col gap-1">
        <LiveLine status={status} since={since} />
      </div>
    </>
  )
}
