import { useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { CircleAlert } from "lucide-react"
import { LogoLoader } from "../PreviewState"
import { Button } from "./button"

/**
 * An area waiting for its content: the mark building itself, always in the middle of the space the
 * content will take. The words are for screen readers only.
 *
 * On its own it is a block in the flow, for a list or a section under a heading. `cover` centres it
 * both ways over the nearest positioned ancestor, for a page, pane or dialog with nothing else in
 * it yet; that ancestor needs `relative`.
 */
function Loading({ size = 32, cover, label, className }: {
  size?: number; cover?: boolean; label?: string; className?: string
}) {
  const t = useT()
  return (
    <output data-slot="loading" className={cn("lb-loading grid place-items-center", cover ? "pointer-events-none absolute inset-0" : "w-full py-10", className)}>
      <LogoLoader size={size} />
      <span className="sr-only">{label ?? t("common.loading", "Loading…")}</span>
    </output>
  )
}

/**
 * What takes the place of `Loading` when the content did not arrive: the same spot, and a way to ask
 * again. A cover lets clicks through everywhere but the button, so tabs under it keep working.
 */
function LoadFailed({ onRetry, cover, className }: { onRetry: () => void; cover?: boolean; className?: string }) {
  const t = useT()
  return (
    <div role="alert" data-slot="load-failed"
      className={cn("flex flex-col items-center justify-center gap-3 text-center", cover ? "pointer-events-none absolute inset-0" : "w-full py-10", className)}>
      <CircleAlert className="size-6 text-fg-dim" strokeWidth={1.5} aria-hidden />
      <p className="text-[13.5px] text-fg-mid">{t("common.loadFailed", "This could not be loaded.")}</p>
      <Button variant="outline" size="sm" className="pointer-events-auto" onClick={onRetry}>{t("common.retry", "Try again")}</Button>
    </div>
  )
}

export { Loading, LoadFailed }
