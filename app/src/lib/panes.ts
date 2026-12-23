/** The workspace's tabs, in order. On their own so the frame drawn before a project exists can show them. */
export type Pane = 'preview' | 'database' | 'code' | 'analytics'
export const PANES: { value: Pane; label: string; key: string }[] = [
  { value: 'preview', label: 'Preview', key: 'pane.preview' }, { value: 'database', label: 'Database', key: 'pane.database' },
  { value: 'code', label: 'Code', key: 'pane.code' }, { value: 'analytics', label: 'Analytics', key: 'pane.analytics' },
]
