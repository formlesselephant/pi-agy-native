/**
 * Standard Antigravity ACP client (`agy acp --disable-telemetry`) using agy's
 * native agent, system prompt, rules, and built-in tools.
 * @module pi-agy-native/acp-client
 */

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { JsonRpcPeer, JsonRpcRemoteError } from './jsonrpc.ts'
import type {
  AcpConfigOption,
  AcpElicitationRequest,
  AcpElicitationResult,
  AcpInitializeResult,
  AcpNewSessionResult,
  AcpPermissionOutcome,
  AcpPermissionRequest,
  AcpPromptResult,
  AcpSessionUpdate,
} from './types.ts'

export interface CommandOutput {
  code: number | null
  stdout: string
  stderr: string
}

export type CommandRunner = (
  argv: readonly string[],
  timeoutMs: number,
) => Promise<CommandOutput>

export interface AcpChild {
  stdin: Writable
  stdout: Readable
  exited: Promise<{ code: number | null; signal: string | null }>
  terminate(): void
  stderrTail(): string
}

export type AcpSpawner = (argv: readonly string[], cwd: string) => AcpChild

export interface AcpSessionListener {
  onUpdate(update: AcpSessionUpdate): void
  onPermission?(
    request: AcpPermissionRequest,
  ): Promise<AcpPermissionOutcome> | AcpPermissionOutcome
  onElicitation?(
    request: AcpElicitationRequest,
  ): Promise<AcpElicitationResult> | AcpElicitationResult
}

export interface ResolveBinaryOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function splitPathDirs(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  const raw = env.PATH ?? env.Path ?? ''
  const sep = platform === 'win32' ? ';' : delimiter
  const dirs: string[] = []
  for (const part of raw.split(sep)) {
    const cleaned = part.trim().replace(/^"(.*)"$/, '$1')
    if (cleaned.length > 0) dirs.push(cleaned)
  }
  return dirs
}

export function resolveAgyBinary(
  configured = '',
  options: ResolveBinaryOptions = {},
): string {
  if (configured.length > 0) {
    if (!isAbsolute(configured)) {
      throw new Error(
        `pi-agy-native: agy path must be absolute, got ${configured}`,
      )
    }
    if (!isFile(configured)) {
      throw new Error(
        `pi-agy-native: configured agy binary not found at ${configured}`,
      )
    }
    return configured
  }
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const exeName = platform === 'win32' ? 'agy.exe' : 'agy'
  const candidates: string[] = []
  if (platform === 'win32') {
    const localAppData =
      env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    candidates.push(join(localAppData, 'agy', 'bin', exeName))
    candidates.push(join(home, '.local', 'bin', exeName))
  } else {
    candidates.push(join(home, '.local', 'bin', exeName))
  }
  for (const dir of splitPathDirs(env, platform)) {
    candidates.push(join(dir, exeName))
  }
  const found = candidates.find((candidate) => isFile(candidate))
  if (found === undefined) {
    throw new Error(
      'pi-agy-native: Antigravity CLI (agy) not found; install it and sign in once with `agy`.',
    )
  }
  return found
}

export function runCommandOutput(
  argv: readonly string[],
  timeoutMs: number,
): Promise<CommandOutput> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = argv
    if (!cmd) {
      reject(new Error('Empty command argv'))
      return
    }
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            child.kill('SIGTERM')
            reject(new Error(`${cmd} timed out after ${timeoutMs}ms`))
          }, timeoutMs)
        : undefined
    child.on('error', (error) => {
      if (timer !== undefined) clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (timer !== undefined) clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

export async function readAgyVersion(
  binary: string,
  run: CommandRunner = runCommandOutput,
): Promise<string> {
  try {
    const result = await run([binary, '--version'], 15_000)
    return (
      (result.stdout.trim() || result.stderr.trim()).split('\n')[0] ??
      'unknown'
    )
  } catch {
    return 'unknown'
  }
}

export function spawnNodeAcp(argv: readonly string[], cwd: string): AcpChild {
  const [cmd, ...args] = argv
  if (!cmd) throw new Error('pi-agy-native: missing ACP executable')
  const child = spawn(cmd, args, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  })
  let stderrBuffer = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderrBuffer += chunk
    if (stderrBuffer.length > 8192) stderrBuffer = stderrBuffer.slice(-8192)
  })
  let settled = false
  const exited = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) => {
      const finish = (res: { code: number | null; signal: string | null }) => {
        settled = true
        resolve(res)
      }
      child.once('close', (code, signal) => finish({ code, signal }))
      child.once('error', () => finish({ code: 1, signal: null }))
    },
  )
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    exited,
    terminate() {
      if (settled || child.killed) return
      child.kill('SIGTERM')
      const killTimer = setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Process may have exited between check and kill.
          }
        }
      }, 2000)
      killTimer.unref?.()
    },
    stderrTail() {
      return stderrBuffer
    },
  }
}

export interface AcpClientOptions {
  argv: readonly string[]
  cwd: string
  spawn?: AcpSpawner
  clientName?: string
  clientVersion?: string
  log?: (message: string) => void
}

export class AcpClient {
  private readonly listeners = new Map<string, AcpSessionListener>()
  private child: AcpChild | undefined
  private peer: JsonRpcPeer | undefined
  private exitError: Error | undefined
  private readonly exitListeners = new Set<(error: Error) => void>()
  private readonly options: AcpClientOptions
  private initInfo: AcpInitializeResult | undefined

  constructor(options: AcpClientOptions) {
    this.options = options
  }

  get alive(): boolean {
    return (
      this.peer !== undefined &&
      !this.peer.isClosed &&
      this.exitError === undefined
    )
  }

  onExit(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  async start(timeoutMs = 30_000): Promise<void> {
    const spawner = this.options.spawn ?? spawnNodeAcp
    const child = spawner(this.options.argv, this.options.cwd)
    this.child = child
    const peer = new JsonRpcPeer(child.stdout, child.stdin, {
      onRequest: (method, params) => this.onRequest(method, params),
      onNotification: (method, params) => this.onNotification(method, params),
      onClose: (error) => this.fail(error),
      onProtocolError: (detail) =>
        this.options.log?.(`acp: dropped frame: ${detail}`),
    })
    this.peer = peer
    void child.exited.then(({ code, signal }) => {
      const tail = child.stderrTail().trim().split('\n').slice(-5).join(' | ')
      const error = new Error(
        `agy acp exited (code=${code ?? 'null'} signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`,
      )
      peer.close(error)
      this.fail(error)
    })
    try {
      this.initInfo = await peer.request<AcpInitializeResult>(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            elicitation: { form: {}, url: {} },
          },
          clientInfo: {
            name: this.options.clientName ?? 'pi-agy-native',
            version: this.options.clientVersion ?? '0.1.0',
          },
        },
        { timeoutMs },
      )
    } catch (error) {
      this.stop()
      throw error
    }
  }

  get agentVersion(): string | undefined {
    const version = this.initInfo?.agentInfo?.version?.trim()
    return version ? version : undefined
  }

  get canLoadSession(): boolean {
    return (
      this.initInfo?.agentCapabilities?.loadSession === true ||
      this.initInfo?.agentCapabilities?.sessionCapabilities?.load !== undefined
    )
  }

  stop(): void {
    const error = new Error('ACP client stopped')
    this.fail(error)
    this.peer?.close(error)
    this.child?.terminate()
  }

  async newSession(
    cwd: string,
    listener: AcpSessionListener,
    timeoutMs = 30_000,
  ): Promise<AcpNewSessionResult> {
    const result = await this.link().request<AcpNewSessionResult>(
      'session/new',
      { cwd, mcpServers: [] },
      { timeoutMs },
    )
    if (this.alive) this.listeners.set(result.sessionId, listener)
    return result
  }

  /**
   * Resume an existing AGY conversation via `session/load`.
   * Attach the listener AFTER the RPC resolves so historical session/update
   * frames replayed during load do not render into the live Pi turn.
   */
  async loadSession(
    sessionId: string,
    cwd: string,
    listener: AcpSessionListener,
    timeoutMs = 30_000,
  ): Promise<AcpNewSessionResult> {
    const result = await this.link().request<Partial<AcpNewSessionResult>>(
      'session/load',
      { sessionId, cwd, mcpServers: [] },
      { timeoutMs },
    )
    const resolvedId = result?.sessionId || sessionId
    if (this.alive) this.listeners.set(resolvedId, listener)
    return { ...result, sessionId: resolvedId }
  }

  setSessionListener(sessionId: string, listener: AcpSessionListener): void {
    if (this.alive) this.listeners.set(sessionId, listener)
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<AcpConfigOption[]> {
    const result = await this.link().request<{
      configOptions?: AcpConfigOption[]
    }>(
      'session/set_config_option',
      { sessionId, configId, value },
      { timeoutMs: 30_000 },
    )
    return result?.configOptions ?? []
  }

  prompt(
    sessionId: string,
    prompt: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<AcpPromptResult> {
    return this.link().request<AcpPromptResult>(
      'session/prompt',
      { sessionId, prompt },
      signal ? { signal } : undefined,
    )
  }

  cancel(sessionId: string): void {
    this.peer?.notify('session/cancel', { sessionId })
  }

  async closeSession(sessionId: string): Promise<void> {
    this.listeners.delete(sessionId)
    if (!this.alive) return
    try {
      await this.link().request(
        'session/close',
        { sessionId },
        { timeoutMs: 10_000 },
      )
    } catch {
      // Best-effort session cleanup.
    }
  }

  private link(): JsonRpcPeer {
    if (
      this.peer === undefined ||
      this.peer.isClosed ||
      this.exitError !== undefined
    ) {
      throw new Error(
        `ACP link unavailable${this.exitError ? `: ${this.exitError.message}` : ''}`,
      )
    }
    return this.peer
  }

  private fail(error: Error): void {
    if (this.exitError !== undefined) return
    this.exitError = error
    this.listeners.clear()
    for (const listener of this.exitListeners) listener(error)
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== 'session/update') return
    const record = params as { sessionId?: string; update?: AcpSessionUpdate }
    if (record.sessionId === undefined || record.update === undefined) return
    this.listeners.get(record.sessionId)?.onUpdate(record.update)
  }

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    if (method === 'session/request_permission') {
      const request = params as AcpPermissionRequest
      const listener = this.listeners.get(request.sessionId)
      const outcome = listener?.onPermission
        ? await listener.onPermission(request)
        : { outcome: 'cancelled' as const }
      return { outcome }
    }
    if (method === 'elicitation/create') {
      const request = params as AcpElicitationRequest
      const listener = this.listeners.get(request.sessionId)
      if (!listener?.onElicitation) return { action: 'decline' }
      return await listener.onElicitation(request)
    }
    this.options.log?.(`acp: refused agent request ${method}`)
    throw new JsonRpcRemoteError(method, {
      code: -32601,
      message: `${method} is not supported by pi-agy-native`,
    })
  }
}
