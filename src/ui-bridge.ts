/**
 * AGY Native <-> Visor UI API v2 producer.
 *
 * Implements the `NativeUiApi` v2 service contract: immutable request/tool
 * snapshots with locked `segment` and `afterContentIndex` anchors, synchronous
 * discovery/ready, connection lifecycle (`connect` / `claim` / `close`) with
 * strict claim ownership isolation, and `decodeHistory` for persisted
 * `pi-agy-native-tools` entries.
 *
 * All discovery and connection paths are strictly synchronous: no `await`,
 * no `async` handlers. Consumers may therefore rely on the API reference being
 * available as soon as `emit()` returns.
 * @module pi-agy-native/ui-bridge
 */

import {
  mapAcpToolName,
  normalizeAcpToolArgs,
  normalizeToolOutput,
  sanitizeJsonArgs,
} from './tool-bridge.ts'
import type {
  CloseReason,
  DiscoverRequest,
  HistoryEnvelope,
  HistoryResult,
  Json,
  LiveSnapshot,
  NativeUiApi,
  Phase,
  PresentationConnection,
  RequestEvent,
  RequestOutcome,
  RequestSnapshot,
  ToolSnapshot,
  ToolStatus,
} from './types.ts'

export const UI_DISCOVER_CHANNEL = 'pi-agy-native:ui-discover:v2'
export const UI_READY_CHANNEL = 'pi-agy-native:ui-ready:v2'
export const TOOLS_ENTRY_CUSTOM_TYPE = 'pi-agy-native-tools'

const TOOL_STATUSES: readonly ToolStatus[] = [
  'pending',
  'in_progress',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]

const REQUEST_OUTCOMES: readonly RequestOutcome[] = [
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'unknown',
]

const PHASES: readonly Phase[] = [
  'connecting',
  'thinking',
  'executing',
  'writing',
  'waiting_permission',
  'waiting_answer',
  'cancelling',
  'idle',
]

/** Hooks the host extension provides so ownership handover stays synchronous. */
export interface UiBridgeHooks {
  /** Called synchronously when a connection acquires the presentation claim. */
  onClaimAcquired: () => void
  /** Called synchronously when the last valid claim holder releases ownership. */
  onClaimReleased: () => void
}

interface RequestState {
  requestId: string
  scopeKey: string
  boundaryEntryId: string | null
  revision: number
  outcome: RequestOutcome
  phase: Phase
  phaseDetail?: string
  startedAt?: number
  endedAt?: number
  tools: Map<string, ToolSnapshot>
  nextOrder: number
  persisted: boolean
}

interface ConnectionState {
  id: number
  sessionKey: string
  scopeKey: string
  onRequest: (event: RequestEvent) => void
  onClose: (reason: CloseReason) => void
  closed: boolean
  holdsClaim: boolean
}

export interface ToolUpdateInput {
  toolCallId: string
  toolName: string
  rawName?: string
  args?: Record<string, unknown>
  status: ToolStatus
  outputText?: string
  outputTruncated?: boolean
  exitCode?: number
  observedStartAt?: number
  endedAt?: number
  durationMs?: number
  argsSummary?: string
  /** Logical tool group segment (>= 0); locked on first creation, ignored on updates. */
  segment?: number
  /** Last assistant content index when tool first appeared (>= -1); locked on first creation. */
  afterContentIndex?: number
}

export interface BridgeOptions {
  generation: string
  hooks?: UiBridgeHooks
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonValue(value: unknown): value is Json {
  if (value === null) return true
  if (typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item))
  if (isPlainObject(value)) {
    return Object.values(value).every((item) => isJsonValue(item))
  }
  return false
}

function freezeJson<T extends Json>(value: T): T {
  if (value !== null && typeof value === 'object') {
    if (Array.isArray(value)) {
      for (const item of value) freezeJson(item)
    } else {
      for (const item of Object.values(value)) freezeJson(item)
    }
    Object.freeze(value)
  }
  return value
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isValidAfterContentIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= -1
}

function isToolStatus(value: unknown): value is ToolStatus {
  return typeof value === 'string' && TOOL_STATUSES.includes(value as ToolStatus)
}

function isRequestOutcome(value: unknown): value is RequestOutcome {
  return (
    typeof value === 'string' &&
    REQUEST_OUTCOMES.includes(value as RequestOutcome)
  )
}

function isPhase(value: unknown): value is Phase {
  return typeof value === 'string' && PHASES.includes(value as Phase)
}

/**
 * Strictly validate and normalize a persisted v2 request snapshot.
 * Returns `undefined` when the payload is malformed.
 */
export function normalizeRequestSnapshot(
  value: unknown,
): RequestSnapshot | undefined {
  if (!isPlainObject(value)) return undefined
  if (value.apiVersion !== undefined && value.apiVersion !== 2) return undefined
  const requestId = optionalString(value.requestId)
  const revision = optionalNumber(value.revision)
  if (!requestId || revision === undefined || revision < 1) return undefined
  if (!isRequestOutcome(value.outcome)) return undefined
  if (!isPhase(value.phase)) return undefined
  if (!Array.isArray(value.tools)) return undefined

  const tools: ToolSnapshot[] = []
  const boundaryEntryId = value.boundaryEntryId
  if (
    boundaryEntryId !== undefined &&
    boundaryEntryId !== null &&
    typeof boundaryEntryId !== 'string'
  ) {
    return undefined
  }
  for (const rawTool of value.tools) {
    if (!isPlainObject(rawTool)) return undefined
    const toolCallId = optionalString(rawTool.toolCallId)
    const toolName = optionalString(rawTool.toolName)
    const order = optionalNumber(rawTool.order)
    const segment = rawTool.segment
    const afterContentIndex = rawTool.afterContentIndex
    if (!toolCallId || !toolName || order === undefined) return undefined
    if (!isNonNegativeSafeInt(segment)) return undefined
    if (!isValidAfterContentIndex(afterContentIndex)) return undefined
    if (!isToolStatus(rawTool.status)) return undefined
    if (!isPlainObject(rawTool.args) || !isJsonValue(rawTool.args)) {
      return undefined
    }
    const outputTruncated = rawTool.outputTruncated
    if (
      outputTruncated !== undefined &&
      typeof outputTruncated !== 'boolean'
    ) {
      return undefined
    }
    const rawName = optionalString(rawTool.rawName)
    const outputText = optionalString(rawTool.outputText)
    const exitCode = optionalNumber(rawTool.exitCode)
    const observedStartAt = optionalNumber(rawTool.observedStartAt)
    const endedAt = optionalNumber(rawTool.endedAt)
    const durationMs = optionalNumber(rawTool.durationMs)
    const argsSummary = optionalString(rawTool.argsSummary)
    tools.push({
      toolCallId,
      order,
      segment,
      afterContentIndex,
      toolName,
      ...(rawName !== undefined ? { rawName } : {}),
      args: rawTool.args as { [key: string]: Json },
      status: rawTool.status,
      ...(outputText !== undefined ? { outputText } : {}),
      ...(outputTruncated !== undefined ? { outputTruncated } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(observedStartAt !== undefined ? { observedStartAt } : {}),
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(argsSummary !== undefined ? { argsSummary } : {}),
    })
  }

  const phaseDetail = optionalString(value.phaseDetail)
  const startedAt = optionalNumber(value.startedAt)
  const endedAt = optionalNumber(value.endedAt)
  return {
    requestId,
    boundaryEntryId:
      typeof boundaryEntryId === 'string' ? boundaryEntryId : null,
    revision,
    outcome: value.outcome,
    phase: value.phase,
    ...(phaseDetail !== undefined ? { phaseDetail } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    tools,
  }
}

/**
 * Decode a persisted `pi-agy-native-tools` entry into a canonical v2 request
 * snapshot. Handles v2 payloads, legacy records without `ui`, and all
 * unsupported/malformed cases described by the API contract.
 */
export function decodeToolsEntry(entry: HistoryEnvelope): HistoryResult {
  if (!entry || entry.customType !== TOOLS_ENTRY_CUSTOM_TYPE) {
    return { kind: 'unsupported', reason: 'type' }
  }
  const data = isPlainObject(entry.data) ? entry.data : undefined
  if (data && data.ui !== undefined && !isPlainObject(data.ui)) {
    return { kind: 'unsupported', reason: 'malformed' }
  }
  const ui = data && isPlainObject(data.ui) ? data.ui : undefined

  if (ui) {
    const apiVersion = ui.apiVersion
    if (apiVersion !== 2) {
      return { kind: 'unsupported', reason: 'version' }
    }
    const request = normalizeRequestSnapshot(ui.request)
    if (!request) {
      return { kind: 'unsupported', reason: 'malformed' }
    }
    return { kind: 'supported', request, legacy: false }
  }

  const legacyCalls = data?.toolCalls
  if (!Array.isArray(legacyCalls)) {
    return { kind: 'unsupported', reason: 'malformed' }
  }
  const tools: ToolSnapshot[] = []
  for (const [index, rawCall] of legacyCalls.entries()) {
    if (!isPlainObject(rawCall)) {
      return { kind: 'unsupported', reason: 'malformed' }
    }
    const toolCallId = optionalString(rawCall.id)
    if (!toolCallId) {
      return { kind: 'unsupported', reason: 'malformed' }
    }
    const rawName = optionalString(rawCall.name) ?? 'tool'
    const kind = optionalString(rawCall.kind)
    const toolName = mapAcpToolName(rawName, kind)
    const locations = Array.isArray(rawCall.locations)
      ? rawCall.locations.filter(
          (loc): loc is string => typeof loc === 'string' && loc.length > 0,
        )
      : undefined
    const rawArgs = isPlainObject(rawCall.rawArgs)
      ? (rawCall.rawArgs as Record<string, unknown>)
      : undefined
    const normalizedArgs = normalizeAcpToolArgs(
      toolName,
      rawArgs,
      locations,
      optionalString(rawCall.argsSummary),
    )
    const status: ToolStatus = isToolStatus(rawCall.status)
      ? rawCall.status
      : 'pending'
    const exitCode = optionalNumber(rawCall.exitCode)
    const output = normalizeToolOutput(optionalString(rawCall.outputText))
    const durationMs = optionalNumber(rawCall.durationMs)
    const argsSummary = optionalString(rawCall.argsSummary)
    tools.push({
      toolCallId,
      order: index,
      segment: 0,
      afterContentIndex: -1,
      toolName,
      rawName,
      args: sanitizeJsonArgs(normalizedArgs),
      status,
      ...(output.outputText !== undefined
        ? { outputText: output.outputText }
        : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(argsSummary !== undefined ? { argsSummary } : {}),
    })
  }
  return {
    kind: 'supported',
    request: {
      requestId: `legacy:${entry.id}`,
      boundaryEntryId: null,
      revision: 1,
      outcome: 'unknown',
      phase: 'idle',
      tools,
    },
    legacy: true,
  }
}

/**
 * Synchronous API v2 service. Owns request snapshots, connection lifecycle and
 * the presentation claim for the currently active scope.
 */
export class NativeUiBridge {
  generation: string
  private readonly hooks: UiBridgeHooks
  private sessionKey: string | undefined
  private scopeKey = 'scope-initial'
  private scopeCounter = 0
  private sequence = 0
  private connectionCounter = 0
  private readonly requests = new Map<string, RequestState>()
  private readonly connections = new Map<number, ConnectionState>()
  private claimOwnerId: number | undefined
  private claimOwnerScopeKey: string | undefined
  private disposed = false

  constructor(options: BridgeOptions) {
    this.generation = options.generation
    this.hooks = options.hooks ?? {
      onClaimAcquired: () => {},
      onClaimReleased: () => {},
    }
  }

  /** True while a valid consumer owns the presentation claim for this scope. */
  get claimed(): boolean {
    return this.claimOwnerId !== undefined
  }

  /** Current session key, or `undefined` when no session context is active. */
  get currentSessionKey(): string | undefined {
    return this.sessionKey
  }

  /** Current scope key (branch view identifier). */
  get currentScopeKey(): string {
    return this.scopeKey
  }

  /** Strictly increasing publication watermark for this generation. */
  get currentSequence(): number {
    return this.sequence
  }

  /** Bind the active session key. Returns true when the session changed. */
  setSession(sessionKey: string | undefined): boolean {
    if (this.sessionKey === sessionKey) return false
    this.sessionKey = sessionKey
    return true
  }

  /**
   * Refresh the scope key (session switch, tree navigation, compaction or
   * rebuild). Old-scope connections are invalidated with `scope_changed`.
   */
  refreshScope(): string {
    this.scopeCounter += 1
    this.scopeKey = `scope-${this.generation}-${this.scopeCounter}`
    for (const connection of [...this.connections.values()]) {
      if (connection.scopeKey !== this.scopeKey) {
        this.invalidateConnection(connection, 'scope_changed')
      }
    }
    // The previous owner belonged to the replaced scope: the new active scope
    // has no valid holder, so Native resumes its own base status.
    if (this.claimOwnerId !== undefined) {
      this.claimOwnerId = undefined
      this.claimOwnerScopeKey = undefined
      try {
        this.hooks.onClaimReleased()
      } catch {
        // Ignore consumer-side failures while restoring base state.
      }
    }
    return this.scopeKey
  }

  /** Drop all runtime state (provider reload). */
  dispose(): void {
    this.disposed = true
    for (const connection of [...this.connections.values()]) {
      this.invalidateConnection(connection, 'provider_reload')
    }
    this.requests.clear()
    this.claimOwnerId = undefined
    this.claimOwnerScopeKey = undefined
  }

  /**
   * Restart a disposed provider service after a host reload. A new generation
   * prevents consumers from accepting stale events from the old instance.
   * Returns false when this bridge was not disposed.
   */
  restart(generation: string): boolean {
    if (!this.disposed) return false
    this.disposed = false
    this.generation = generation
    this.sequence = 0
    this.scopeCounter = 0
    this.scopeKey = `scope-${generation}-0`
    this.sessionKey = undefined
    this.claimOwnerId = undefined
    this.claimOwnerScopeKey = undefined
    this.requests.clear()
    return true
  }

  // -------------------------------------------------------------------------
  // Request lifecycle
  // -------------------------------------------------------------------------

  /** Start a new provider request and publish its initial snapshot. */
  beginRequest(input: {
    requestId: string
    boundaryEntryId: string | null
    startedAt?: number
  }): RequestSnapshot {
    const state: RequestState = {
      requestId: input.requestId,
      scopeKey: this.scopeKey,
      boundaryEntryId: input.boundaryEntryId,
      revision: 0,
      outcome: 'running',
      phase: 'connecting',
      ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
      tools: new Map(),
      nextOrder: 0,
      persisted: false,
    }
    this.requests.set(input.requestId, state)
    return this.publish(state)
  }

  /** Update or insert a tool inside a request and publish the new snapshot. */
  updateTool(requestId: string, update: ToolUpdateInput): RequestSnapshot | undefined {
    const state = this.requests.get(requestId)
    if (!state) return undefined
    const existing = state.tools.get(update.toolCallId)
    const order = existing ? existing.order : state.nextOrder++
    // Anchor fields are immutable once a toolCallId is first created.
    const segment = existing ? existing.segment : (update.segment ?? 0)
    const afterContentIndex = existing
      ? existing.afterContentIndex
      : (update.afterContentIndex ?? -1)
    if (!isNonNegativeSafeInt(segment)) {
      throw new RangeError(`Invalid tool segment: ${String(segment)}`)
    }
    if (!isValidAfterContentIndex(afterContentIndex)) {
      throw new RangeError(
        `Invalid tool afterContentIndex: ${String(afterContentIndex)}`,
      )
    }
    // A non-zero exit code always means failure, even when the provider
    // reports the tool call as "completed".
    const status: ToolStatus =
      update.exitCode !== undefined && update.exitCode !== 0
        ? 'failed'
        : update.status
    const output = update.outputText !== undefined
      ? normalizeToolOutput(update.outputText, update.outputTruncated)
      : {
          ...(existing?.outputText !== undefined
            ? { outputText: existing.outputText }
            : {}),
          ...(existing?.outputTruncated !== undefined
            ? { outputTruncated: existing.outputTruncated }
            : {}),
        }
    const next: ToolSnapshot = Object.freeze({
      toolCallId: update.toolCallId,
      order,
      segment,
      afterContentIndex,
      toolName: update.toolName,
      ...(update.rawName ? { rawName: update.rawName } : {}),
      args: freezeJson(sanitizeJsonArgs(update.args)),
      status,
      ...(output.outputText !== undefined
        ? { outputText: output.outputText }
        : {}),
      ...(output.outputTruncated !== undefined
        ? { outputTruncated: output.outputTruncated }
        : {}),
      ...(update.exitCode !== undefined ? { exitCode: update.exitCode } : {}),
      ...(update.observedStartAt !== undefined
        ? { observedStartAt: update.observedStartAt }
        : {}),
      ...(update.endedAt !== undefined ? { endedAt: update.endedAt } : {}),
      ...(update.durationMs !== undefined ? { durationMs: update.durationMs } : {}),
      ...(update.argsSummary ? { argsSummary: update.argsSummary } : {}),
    })
    state.tools.set(update.toolCallId, next)
    return this.publish(state)
  }

  /** Advance the request phase (thinking / executing / waiting / idle). */
  setPhase(
    requestId: string,
    phase: Phase,
    phaseDetail?: string,
  ): RequestSnapshot | undefined {
    const state = this.requests.get(requestId)
    if (!state) return undefined
    state.phase = phase
    if (phaseDetail !== undefined) {
      state.phaseDetail = phaseDetail
    } else {
      delete state.phaseDetail
    }
    return this.publish(state)
  }

  /**
   * Settle a request with a terminal outcome. The revision is advanced so the
   * returned snapshot is the final content revision, but no event is published
   * yet: the host persists the terminal record first and publishes afterwards.
   */
  settleRequest(
    requestId: string,
    outcome: RequestOutcome,
    options: { endedAt?: number; phaseDetail?: string } = {},
  ): RequestSnapshot | undefined {
    const state = this.requests.get(requestId)
    if (!state) return undefined
    state.outcome = outcome
    state.phase = 'idle'
    if (options.phaseDetail !== undefined) {
      state.phaseDetail = options.phaseDetail
    } else {
      delete state.phaseDetail
    }
    if (options.endedAt !== undefined) {
      state.endedAt = options.endedAt
    }
    for (const tool of state.tools.values()) {
      if (tool.status === 'pending' || tool.status === 'in_progress') {
        state.tools.set(
          tool.toolCallId,
          Object.freeze({
            ...tool,
            status:
              outcome === 'cancelled'
                ? 'cancelled'
                : outcome === 'interrupted'
                  ? 'interrupted'
                  : 'failed',
          }),
        )
      }
    }
    state.revision += 1
    return this.buildSnapshot(state)
  }

  /** Publish the current request state without changing its revision. */
  publishRequest(requestId: string): RequestSnapshot | undefined {
    const state = this.requests.get(requestId)
    if (!state) return undefined
    return this.publish(state, false)
  }

  /** Settle a request with a terminal outcome and publish the final snapshot. */
  finalizeRequest(
    requestId: string,
    outcome: RequestOutcome,
    options: { endedAt?: number; phaseDetail?: string } = {},
  ): RequestSnapshot | undefined {
    const settled = this.settleRequest(requestId, outcome, options)
    if (!settled) return undefined
    return this.publishRequest(requestId)
  }

  /** Mark a request as persisted so it leaves the runtime snapshot cache. */
  markPersisted(requestId: string): void {
    const state = this.requests.get(requestId)
    if (!state) return
    state.persisted = true
    this.requests.delete(requestId)
  }

  /** Current snapshot for a request (used by the persistence path). */
  getRequest(requestId: string): RequestSnapshot | undefined {
    const state = this.requests.get(requestId)
    return state ? this.buildSnapshot(state) : undefined
  }

  /** Build the live snapshot for the currently active scope. */
  buildLiveSnapshot(): LiveSnapshot {
    const requests: RequestSnapshot[] = []
    for (const state of this.requests.values()) {
      if (state.scopeKey !== this.scopeKey) continue
      requests.push(this.buildSnapshot(state))
    }
    requests.sort((a, b) => a.requestId.localeCompare(b.requestId))
    return Object.freeze({
      apiVersion: 2,
      generation: this.generation,
      sessionKey: this.sessionKey ?? '',
      scopeKey: this.scopeKey,
      sequence: this.sequence,
      requests: Object.freeze(requests),
    })
  }

  // -------------------------------------------------------------------------
  // Consumer connections
  // -------------------------------------------------------------------------

  /** Register a consumer connection. Returns `undefined` on context mismatch. */
  connect(options: {
    sessionKey: string
    onRequest: (event: RequestEvent) => void
    onClose: (reason: CloseReason) => void
  }): PresentationConnection | undefined {
    if (this.disposed) return undefined
    if (!this.sessionKey || options.sessionKey !== this.sessionKey) {
      return undefined
    }
    const id = ++this.connectionCounter
    const connection: ConnectionState = {
      id,
      sessionKey: options.sessionKey,
      scopeKey: this.scopeKey,
      onRequest: options.onRequest,
      onClose: options.onClose,
      closed: false,
      holdsClaim: false,
    }
    this.connections.set(id, connection)
    const snapshot = this.buildLiveSnapshot()
    const bridge = this
    return {
      snapshot,
      claim(): boolean {
        return bridge.claim(connection)
      },
      close(): void {
        bridge.closeConnection(connection, 'released')
      },
    }
  }

  /**
   * Handle a discovery payload. The service reference is accepted
   * synchronously so callers can rely on it right after `emit()` returns.
   */
  handleDiscover(payload: unknown): boolean {
    if (!payload || typeof payload !== 'object') return false
    const request = payload as Partial<DiscoverRequest>
    if (request.apiVersion !== 2) return false
    if (typeof request.accept !== 'function') return false
    try {
      request.accept(this.api())
    } catch {
      return false
    }
    return true
  }

  /** The public API object handed to consumers. */
  api(): NativeUiApi {
    const bridge = this
    return {
      apiVersion: 2,
      generation: this.generation,
      connect(options): PresentationConnection | undefined {
        return bridge.connect(options)
      },
      decodeHistory(entry: HistoryEnvelope): HistoryResult {
        return decodeToolsEntry(entry)
      },
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private buildSnapshot(state: RequestState): RequestSnapshot {
    const tools = Object.freeze(
      [...state.tools.values()].sort((a, b) => a.order - b.order),
    )
    return Object.freeze({
      requestId: state.requestId,
      boundaryEntryId: state.boundaryEntryId,
      revision: state.revision,
      outcome: state.outcome,
      phase: state.phase,
      ...(state.phaseDetail ? { phaseDetail: state.phaseDetail } : {}),
      ...(state.startedAt !== undefined ? { startedAt: state.startedAt } : {}),
      ...(state.endedAt !== undefined ? { endedAt: state.endedAt } : {}),
      tools,
    })
  }

  private publish(state: RequestState, advanceRevision = true): RequestSnapshot {
    if (advanceRevision) {
      state.revision += 1
    }
    const snapshot = this.buildSnapshot(state)
    this.sequence += 1
    const event: RequestEvent = Object.freeze({
      apiVersion: 2,
      generation: this.generation,
      sessionKey: this.sessionKey ?? '',
      scopeKey: state.scopeKey,
      sequence: this.sequence,
      request: snapshot,
    })
    for (const connection of [...this.connections.values()]) {
      if (connection.closed) continue
      if (connection.scopeKey !== state.scopeKey) continue
      try {
        connection.onRequest(event)
      } catch {
        // Consumer errors close only that connection; ownership isolation is
        // enforced by closeConnection().
        this.closeConnection(connection, 'consumer_error')
      }
    }
    return snapshot
  }

  private claim(connection: ConnectionState): boolean {
    if (this.disposed || connection.closed) return false
    if (connection.scopeKey !== this.scopeKey) return false
    if (this.claimOwnerId === connection.id) return true
    if (this.claimOwnerId !== undefined) return false
    this.claimOwnerId = connection.id
    this.claimOwnerScopeKey = connection.scopeKey
    connection.holdsClaim = true
    try {
      this.hooks.onClaimAcquired()
    } catch {
      // Ignore consumer-side failures during the handover.
    }
    return true
  }

  /**
   * Close a connection. Ownership is only released when the closed connection
   * is the valid claim holder of the *currently active* scope; non-holders and
   * stale-scope connections never affect the current owner.
   */
  private closeConnection(connection: ConnectionState, reason: CloseReason): void {
    if (connection.closed) return
    connection.closed = true
    const wasActiveOwner = this.isActiveOwner(connection)
    if (wasActiveOwner) {
      this.claimOwnerId = undefined
      this.claimOwnerScopeKey = undefined
    }
    connection.holdsClaim = false
    this.connections.delete(connection.id)
    if (wasActiveOwner && !this.hasOtherValidOwner()) {
      try {
        this.hooks.onClaimReleased()
      } catch {
        // Ignore consumer-side failures while restoring base state.
      }
    }
    if (reason === 'consumer_error') {
      // The consumer already failed; no further callback is expected.
      return
    }
    try {
      connection.onClose(reason)
    } catch {
      // Consumer callback errors must not break Native bookkeeping.
    }
  }

  /** Invalidate a connection (scope change / provider reload). */
  private invalidateConnection(connection: ConnectionState, reason: CloseReason): void {
    if (connection.closed) return
    const wasActiveOwner = this.isActiveOwner(connection)
    connection.closed = true
    if (wasActiveOwner) {
      this.claimOwnerId = undefined
      this.claimOwnerScopeKey = undefined
    }
    connection.holdsClaim = false
    this.connections.delete(connection.id)
    if (wasActiveOwner && !this.hasOtherValidOwner()) {
      try {
        this.hooks.onClaimReleased()
      } catch {
        // Ignore consumer-side failures while restoring base state.
      }
    }
    try {
      connection.onClose(reason)
    } catch {
      // Consumer callback errors must not break Native bookkeeping.
    }
  }

  /** True when the given connection is the valid claim holder of the active scope. */
  private isActiveOwner(connection: ConnectionState): boolean {
    return (
      this.claimOwnerId === connection.id &&
      this.claimOwnerScopeKey === this.scopeKey
    )
  }

  private hasOtherValidOwner(): boolean {
    if (this.claimOwnerId === undefined) return false
    const owner = this.connections.get(this.claimOwnerId)
    return Boolean(
      owner &&
        !owner.closed &&
        owner.scopeKey === this.scopeKey &&
        this.claimOwnerScopeKey === this.scopeKey,
    )
  }
}
