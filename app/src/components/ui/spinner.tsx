import { cn } from "@/lib/utils"
import { Loader2Icon } from "lucide-react"

/**
 * The inline wait: inside a button, or in front of a line that says what is happening. Decorative,
 * because the words beside it carry the meaning. A whole area that is waiting shows `Loading`.
 */
function Spinner({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <Loader2Icon data-slot="spinner" aria-hidden className={cn("size-4 shrink-0 animate-spin", className)} {...props} />
  )
}

export { Spinner }
