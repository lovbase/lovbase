/** Context-tagged console logging: `[context] message`. Workers Logs and `docker logs` both read stdout. */
export class Logger {
  constructor(private readonly context = 'app') {}
  private line(message: unknown, extra: unknown[]) {
    const text = message instanceof Error ? (message.stack ?? message.message) : String(message)
    return [`[${this.context}] ${text}`, ...extra]
  }
  log(message: unknown, ...extra: unknown[]) { console.log(...this.line(message, extra)) }
  warn(message: unknown, ...extra: unknown[]) { console.warn(...this.line(message, extra)) }
  error(message: unknown, ...extra: unknown[]) { console.error(...this.line(message, extra)) }
  debug(message: unknown, ...extra: unknown[]) { console.debug(...this.line(message, extra)) }
}
