/**
 * One shape for every line in the rail. Icons, project initials and avatars share a centre line
 * 18px in, whatever their size, and their labels start together.
 */
export const SIDEBAR_ROW = 'flex items-center h-8 rounded-[10px] text-[13px] whitespace-nowrap overflow-hidden transition-colors'
/** Where you are is the only raised row; everything else is flat until pointed at. */
export const ROW_ON = 'bg-panel text-fg font-medium shadow-[inset_0_0_0_1px_var(--t-edge)]'
export const ROW_OFF = 'text-fg-mid hover:text-fg hover:bg-fg/5'
