import 'reflect-metadata'

// ── Dependency injection, without a framework ──
// Services keep their constructor-parameter style: `@Injectable()` makes the compiler emit
// `design:paramtypes` (SWC in the bundle, Bun in tests), and the container below reads it. One
// container per process holds one instance of each class, which is what Nest's module graph
// amounted to in practice — every module either was global or imported what it used.

export type Type<T = any> = abstract new (...args: any[]) => T
export type Token<T = any> = Type<T> | symbol

export interface OnModuleInit { onModuleInit(): unknown }
export interface OnApplicationShutdown { onApplicationShutdown(signal?: string): unknown }

const INJECT = Symbol('di:inject')
const OPTIONAL = Symbol('di:optional')

/** Marks a class for constructor injection. The decorator exists for the metadata it causes. */
export const Injectable = (): ClassDecorator => () => {}

function paramMeta(key: symbol, value: unknown): ParameterDecorator {
  return (target, _prop, index) => {
    const map: Record<number, unknown> = { ...Reflect.getOwnMetadata(key, target) }
    map[index] = value
    Reflect.defineMetadata(key, map, target)
  }
}

/** Inject by token rather than by the parameter's type (pools, Better Auth). */
export const Inject = (token: symbol): ParameterDecorator => paramMeta(INJECT, token)
/** Resolve to `undefined` instead of failing when the dependency cannot be built. */
export const Optional = (): ParameterDecorator => paramMeta(OPTIONAL, true)

const describe = (t: Token) => (typeof t === 'symbol' ? t.description ?? 'symbol' : t.name)

export class Container {
  private readonly factories = new Map<Token, (c: Container) => unknown>()
  private readonly instances = new Map<Token, unknown>()
  /** Creation order; shutdown runs in reverse so a service stops before what it depends on. */
  private readonly created: unknown[] = []
  private readonly resolving: Token[] = []

  /** Register a value or factory for a token. Classes need no registration. */
  provide<T>(token: Token<T>, factory: (c: Container) => T): this {
    this.factories.set(token, factory)
    return this
  }

  get<T>(token: Token<T>): T {
    if (this.instances.has(token)) return this.instances.get(token) as T
    if (this.resolving.includes(token))
      throw new Error(`dependency cycle: ${[...this.resolving, token].map(describe).join(' → ')}`)
    this.resolving.push(token)
    try {
      const instance = this.build(token)
      this.instances.set(token, instance)
      this.created.push(instance)
      return instance as T
    } finally {
      this.resolving.pop()
    }
  }

  private build(token: Token): unknown {
    const factory = this.factories.get(token)
    if (factory) return factory(this)
    if (typeof token === 'symbol') throw new Error(`no provider for ${describe(token)}`)
    const types: unknown[] = Reflect.getMetadata('design:paramtypes', token) ?? []
    if (token.length > types.length)
      throw new Error(`${token.name} has constructor parameters but no metadata; is it @Injectable()?`)
    const tokens: Record<number, symbol> = Reflect.getOwnMetadata(INJECT, token) ?? {}
    const optional: Record<number, boolean> = Reflect.getOwnMetadata(OPTIONAL, token) ?? {}
    const args = types.map((type, i) => {
      const dep = (tokens[i] ?? type) as Token | undefined
      if (!dep || dep === Object) {
        if (optional[i]) return undefined
        throw new Error(`${token.name}: cannot resolve constructor parameter ${i}`)
      }
      if (!optional[i]) return this.get(dep)
      try { return this.get(dep) } catch { return undefined }
    })
    return new (token as unknown as new (...a: unknown[]) => unknown)(...args)
  }

  /** Build eagerly, without running any `onModuleInit`. */
  create(roots: Token[]): this {
    for (const t of roots) this.get(t)
    return this
  }

  /** Build eagerly and run `onModuleInit` in creation order, as Nest did at boot. */
  async init(roots: Token[]): Promise<this> {
    this.create(roots)
    for (const i of this.created.slice()) await (i as Partial<OnModuleInit>).onModuleInit?.()
    return this
  }

  private closing: Promise<void> | null = null
  /** `onApplicationShutdown` in reverse creation order. Idempotent. */
  close(signal?: string): Promise<void> {
    this.closing ??= (async () => {
      for (const i of this.created.toReversed()) {
        try { await (i as Partial<OnApplicationShutdown>).onApplicationShutdown?.(signal) }
        catch (err) { console.error('[di] shutdown hook failed:', err) }
      }
    })()
    return this.closing
  }

  /** SIGTERM / SIGINT run the shutdown hooks, then exit. */
  enableShutdownHooks(): this {
    for (const signal of ['SIGTERM', 'SIGINT'] as const)
      process.once(signal, () => void this.close(signal).finally(() => process.exit(0)))
    return this
  }
}
