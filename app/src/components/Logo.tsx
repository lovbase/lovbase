import type { SVGAttributes } from 'react'

/** The base and the block that sits in it, in painting order. */
export const LOGO_COLORS = ['#2f6df6', '#ff6a55'] as const

/** An L, which is the base, and a block set into it, which is the app built on top. */
const LOGO_PIECES = [
  'M6 2H8A4 4 0 0 1 12 6V15.5A4.5 4.5 0 0 0 16.5 20H26A4 4 0 0 1 30 24V26A4 4 0 0 1 26 30H9A7 7 0 0 1 2 23V6A4 4 0 0 1 6 2Z',
  'M18 2H26A4 4 0 0 1 30 6V14A4 4 0 0 1 26 18H16.5A2.5 2.5 0 0 1 14 15.5V6A4 4 0 0 1 18 2Z',
] as const

/**
 * The mark's two pieces on a 32-unit canvas, each painted by `paint(i)`. Every straight edge is on
 * an even unit, so it lands on a whole pixel at 16px and the gap stays open in a browser tab.
 * The same paths are in public/favicon.svg and .github/assets/logo.svg.
 */
export function logoPieces(paint: (i: number) => SVGAttributes<SVGPathElement>) {
  return LOGO_PIECES.map((d, i) => <path key={d} d={d} {...paint(i)} />)
}

export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className="shrink-0">
      {logoPieces((i) => ({ fill: LOGO_COLORS[i] }))}
    </svg>
  )
}
