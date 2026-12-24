/**
 * One shape for every line in the rail. Icons, project initials and avatars share a centre line
 * 18px in, whatever their size, and their labels start together. The folded rail is twice that plus
 * its padding, so nothing moves sideways when it folds. Taller on a phone, where a finger does the pointing.
 */
export const SIDEBAR_ROW = 'flex items-center h-[30px] max-sm:h-9 rounded-[8px] text-[13px] whitespace-nowrap overflow-hidden transition-colors'
/** Where you are is the only raised row; everything else is flat until pointed at. */
export const ROW_ON = 'bg-panel text-fg font-medium shadow-[inset_0_0_0_1px_var(--t-edge)]'
export const ROW_OFF = 'text-fg-mid hover:text-fg hover:bg-fg/5'
