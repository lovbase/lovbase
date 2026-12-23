import type { ReactNode } from "react"
import { Toast as ToastPrimitive } from "@base-ui/react/toast"
import { CircleAlert, CircleCheck, XIcon } from "lucide-react"

import { useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"
import { Button } from "./button"

type ToastData = { action?: ReactNode }

const useToastManager = () => ToastPrimitive.useToastManager<ToastData>()

/**
 * Short messages about something that happened elsewhere. They sit under the page header on the
 * right, clear of the chat composer, and leave on their own; hovering or focusing one holds it.
 */
function ToastProvider({ children }: { children: ReactNode }) {
  return (
    <ToastPrimitive.Provider limit={3}>
      {children}
      <ToastPrimitive.Portal>
        <ToastPrimitive.Viewport
          data-slot="toast-viewport"
          className="fixed top-16 right-4 z-50 flex w-[calc(100vw-2rem)] max-w-[22rem] flex-col gap-2 outline-none"
        >
          <Toasts />
        </ToastPrimitive.Viewport>
      </ToastPrimitive.Portal>
    </ToastPrimitive.Provider>
  )
}

function Toasts() {
  const t = useT()
  const { toasts } = useToastManager()
  return toasts.map((toast) => (
    <ToastPrimitive.Root
      key={toast.id}
      toast={toast}
      data-slot="toast"
      swipeDirection={["right", "up"]}
      className={cn(
        "relative w-full rounded-xl border border-edge bg-panel p-4 text-fg shadow-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        "translate-x-(--toast-swipe-movement-x) translate-y-(--toast-swipe-movement-y) transition-[opacity,translate] duration-200 ease-out data-swiping:transition-none motion-reduce:transition-none",
        "data-starting-style:translate-x-4 data-starting-style:opacity-0 data-ending-style:opacity-0 data-limited:hidden"
      )}
    >
      <ToastPrimitive.Content className="flex items-start gap-3">
        {toast.type === "error" && <CircleAlert className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden />}
        {toast.type === "success" && <CircleCheck className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />}
        <div className="min-w-0 flex-1">
          <ToastPrimitive.Title className="pr-6 text-sm font-medium" />
          <ToastPrimitive.Description render={<div />} className="mt-1 text-xs leading-relaxed text-fg-dim" />
          {toast.data?.action && <div className="mt-3">{toast.data.action}</div>}
        </div>
      </ToastPrimitive.Content>
      <ToastPrimitive.Close
        aria-label={t("feedback.close", "Close")}
        render={<Button variant="ghost" size="icon-sm" className="absolute top-2.5 right-2.5" />}
      >
        <XIcon />
      </ToastPrimitive.Close>
    </ToastPrimitive.Root>
  ))
}

export { ToastProvider, useToastManager }
