/** A coloured initial. The hue is a hash of the name, so a project or workspace keeps its colour for life. */
export function Badge({ name, size = 'sm' }: { name: string; size?: 'sm' | 'lg' }) {
  let h = 0
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) % 360
  return (
    <span aria-hidden className={`shrink-0 grid place-items-center rounded-md font-semibold ${size === 'lg' ? 'size-6 text-[12px]' : 'size-5 text-[10.5px]'}`}
      style={{ background: `hsl(${h} 85% 94%)`, color: `hsl(${h} 60% 40%)` }}>
      {[...name][0]?.toUpperCase()}
    </span>
  )
}
