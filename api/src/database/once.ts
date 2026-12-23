import { ONCE } from '@lovbase/core/platformdb'

/**
 * Marks statements that carry a database over from an older shape: the platform database runs them
 * on one schema change only, and skips those with nothing to work on (a new database never had the
 * old tables). See `PlatformServer.migrate`.
 */
export const once = (name: string, statements: readonly string[]) => statements.map((sql) => `${ONCE}${name} */ ${sql}`)
