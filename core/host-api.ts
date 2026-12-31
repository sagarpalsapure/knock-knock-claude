// The small host interface the core runs on: storage, settings, request handlers, events,
// notifications and commands. src/host.ts implements it with files in KNOCK_HOME.
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
export type Disposable = { dispose(): void }
export type DataChange = { key: string }

export type HostApi = {
  readonly storage: {
    /** `null` when the key is absent. */
    get(key: string): Promise<JsonValue | null>
    set(key: string, value: JsonValue): Promise<void>
    delete(key: string): Promise<void>
    keys(): Promise<string[]>
    onDidChange(listener: (change: DataChange) => void): Disposable
  }
  readonly settings: {
    get(): Promise<Record<string, JsonValue>>
    get(key: string): Promise<JsonValue | undefined>
    set(key: string, value: JsonValue): Promise<void>
    onDidChange(listener: (change: DataChange) => void): Disposable
  }
  readonly panels: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handle(name: string, handler: (input: any, context: unknown) => unknown): Disposable
    post(event: string, payload?: unknown): void
  }
  readonly host: {
    call(method: string, ...args: unknown[]): Promise<unknown>
    has(method: string): boolean
  }
  readonly commands: {
    register(commandId: string, handler: (args: unknown, context: unknown) => unknown): Disposable
  }
}
