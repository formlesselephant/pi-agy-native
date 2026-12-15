/**
 * Newline-delimited JSON-RPC 2.0 peer over stdio streams.
 * Supports numeric and string request IDs and async incoming request handlers.
 * @module pi-agy-native/jsonrpc
 */

import type { Readable, Writable } from 'node:stream'

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export class JsonRpcRemoteError extends Error {
  override readonly name = 'JsonRpcRemoteError'
  readonly method: string
  readonly rpc: JsonRpcErrorObject

  constructor(method: string, rpc: JsonRpcErrorObject) {
    super(`${method}: ${rpc.message}`)
    this.method = method
    this.rpc = rpc
  }
}

export class JsonRpcClosedError extends Error {
  override readonly name = 'JsonRpcClosedError'
}

export interface JsonRpcHandlers {
  onRequest(method: string, params: unknown): Promise<unknown> | unknown
  onNotification(method: string, params: unknown): void
  onClose?(error: Error): void
  onProtocolError?(detail: string): void
}

interface PendingRequest {
  method: string
  resolve(value: unknown): void
  reject(error: Error): void
}

export interface JsonRpcRequestOptions {
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
}

export class JsonRpcPeer {
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private buffer = ''
  private closed: Error | undefined
  private readonly output: Writable
  private readonly handlers: JsonRpcHandlers

  constructor(input: Readable, output: Writable, handlers: JsonRpcHandlers) {
    this.output = output
    this.handlers = handlers
    input.setEncoding('utf8')
    input.on('data', (chunk: string) => this.onData(chunk))
    input.on('end', () =>
      this.close(new JsonRpcClosedError('ACP stream ended')),
    )
    input.on('error', (error: Error) => this.close(error))
    output.on('error', (error: Error) => this.close(error))
  }

  get isClosed(): boolean {
    return this.closed !== undefined
  }

  request<T = unknown>(
    method: string,
    params: unknown,
    options: JsonRpcRequestOptions = {},
  ): Promise<T> {
    if (this.closed !== undefined) {
      return Promise.reject(
        new JsonRpcClosedError(
          `${method}: transport closed (${this.closed.message})`,
        ),
      )
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        this.pending.delete(id)
        cleanup()
        reject(
          options.signal?.reason instanceof Error
            ? options.signal.reason
            : new Error(`${method}: aborted`),
        )
      }
      this.pending.set(id, {
        method,
        resolve: (value) => {
          cleanup()
          resolve(value as T)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
      })
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id)
          cleanup()
          reject(
            new Error(`${method}: no response within ${options.timeoutMs}ms`),
          )
        }, options.timeoutMs)
      }
      if (options.signal?.aborted === true) {
        onAbort()
        return
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    if (this.closed === undefined) {
      this.write({ jsonrpc: '2.0', method, params })
    }
  }

  close(error: Error): void {
    if (this.closed !== undefined) return
    this.closed = error
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.reject(new JsonRpcClosedError(`${pending.method}: ${error.message}`))
    }
    this.handlers.onClose?.(error)
  }

  private write(message: unknown): void {
    try {
      this.output.write(`${JSON.stringify(message)}\n`)
    } catch (error) {
      this.close(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line.length > 0) this.onLine(line)
      newline = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed)
      ) {
        throw new Error('not an object')
      }
      message = parsed as Record<string, unknown>
    } catch {
      this.handlers.onProtocolError?.(`unparsable frame: ${line.slice(0, 200)}`)
      return
    }

    const method = typeof message.method === 'string' ? message.method : undefined
    const id = message.id
    if (method === undefined) {
      if (typeof id !== 'number') {
        this.handlers.onProtocolError?.(
          `response without numeric id: ${line.slice(0, 200)}`,
        )
        return
      }
      const pending = this.pending.get(id)
      if (pending === undefined) return
      this.pending.delete(id)
      if (message.error !== undefined) {
        const rpc =
          message.error !== null &&
          typeof message.error === 'object' &&
          !Array.isArray(message.error)
            ? (message.error as Partial<JsonRpcErrorObject>)
            : {}
        pending.reject(
          new JsonRpcRemoteError(pending.method, {
            code: typeof rpc.code === 'number' ? rpc.code : -32603,
            message:
              typeof rpc.message === 'string' ? rpc.message : 'unknown error',
            ...(rpc.data === undefined ? {} : { data: rpc.data }),
          }),
        )
      } else {
        pending.resolve(message.result)
      }
      return
    }

    if (id === undefined || id === null) {
      try {
        this.handlers.onNotification(method, message.params)
      } catch (error) {
        this.handlers.onProtocolError?.(
          `notification handler for ${method} failed: ${String(error)}`,
        )
      }
      return
    }

    if (typeof id !== 'number' && typeof id !== 'string') {
      this.handlers.onProtocolError?.(
        `request with invalid id: ${line.slice(0, 200)}`,
      )
      return
    }

    void Promise.resolve()
      .then(() => this.handlers.onRequest(method, message.params))
      .then(
        (result) => this.write({ jsonrpc: '2.0', id, result: result ?? null }),
        (error: unknown) => {
          const rpc =
            error instanceof JsonRpcRemoteError
              ? error.rpc
              : {
                  code: -32603,
                  message:
                    error instanceof Error ? error.message : String(error),
                }
          this.write({ jsonrpc: '2.0', id, error: rpc })
        },
      )
  }
}
