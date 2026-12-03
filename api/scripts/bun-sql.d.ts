// The slice of Bun's built-in SQL client that the one-off migration script uses. The repository
// does not install bun-types (the API's own code runs on Node and Workers too).
declare module 'bun' {
  export interface SQL {
    <T = any>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>
    unsafe<T = any>(query: string, params?: unknown[]): Promise<T[]>
    close(): Promise<void>
  }
  export const SQL: new (url: string | undefined, options?: { max?: number }) => SQL
}
