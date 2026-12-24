import type { CSSProperties } from 'react'

/**
 * A coloured initial. The hue is a hash of the name, so a project or workspace keeps its colour for
 * life. Square, because round is for people.
 */
export function Badge({ name, size = 'sm' }: { name: string; size?: 'sm' | 'lg' }) {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 360
  // Names that differ by a character land a few degrees apart; the golden angle pulls them away.
  h = Math.round(h * 137.508) % 360
  return (
    // OKLCH, so yellow is as easy to read as blue.
    <span aria-hidden style={{ '--h': h } as CSSProperties}
      className={`shrink-0 grid place-items-center font-semibold bg-[oklch(0.9_0.05_var(--h))] text-[oklch(0.42_0.11_var(--h))] dark:bg-[oklch(0.34_0.055_var(--h))] dark:text-[oklch(0.87_0.08_var(--h))]
                  ${size === 'lg' ? 'size-6 rounded-[7px] text-[12px]' : 'size-5 rounded-[6px] text-[10.5px]'}`}>
      {[...name][0]?.toUpperCase()}
    </span>
  )
}
