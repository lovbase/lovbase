import { useEffect, useState } from 'react'
import { LOGO_COLORS, logoCells } from './Logo'

/** While a turn runs, at its end: what it is doing, and for how long. The one live status on screen. */
export function LiveLine({ status, since }: { status: string; since?: number }) {
  return (
    <output className="flex min-h-7 items-center gap-2 text-[13px]">
      <svg width={14} height={14} viewBox="0 0 32 32" aria-hidden className="lb-working shrink-0">
        {logoCells((i) => ({ fill: LOGO_COLORS[i] }), true)}
      </svg>
      <span className="lb-shimmer min-w-0 truncate">{status}</span>
      <Elapsed since={since} />
    </output>
  )
}

/**
 * A clock that ticks while something is running. Rendered only for live work: a reloaded
 * transcript knows what a finished turn cost and how long it took, but not when a step began.
 */
function Elapsed({ since }: { since?: number }) {
  const [ms, setMs] = useState(0)
  // The start is taken in the effect, not in render: reading the clock while rendering is reading
  // something that changes on its own, and React is entitled to render twice.
  useEffect(() => {
    const from = since || Date.now()
    const tick = () => setMs(Date.now() - from)
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [since])
  return <span className="shrink-0 font-sans text-[12px] text-fg-dim/80 tabular-nums">{took(Math.max(0, ms))}</span>
}

/** Seconds under a minute, m+s above it — a turn is rarely long enough to want anything else. */
export function took(ms: number): string {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}
