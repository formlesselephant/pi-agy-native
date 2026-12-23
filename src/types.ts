/**
 * Shared protocol, configuration, and transcript entry types for pi-agy-native.
 * @module pi-agy-native/types
 */

export const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
export type Effort = (typeof EFFORTS)[number]
export const DEFAULT_EFFORTS: readonly Effort[] = ['low', 'medium', 'high']

export const AGY_MODES = ['default', 'accept-edits', 'auto', 'plan'] as const
export type AgyMode = (typeof AGY_MODES)[number]

export const TOOL_PERMISSIONS = [
  'always-proceed',
  'request-review',
  'strict',
  'proceed-in-sandbox',
] as const
export type ToolPermissionPolicy = (typeof TOOL_PERMISSIONS)[number]

export const QUOTA_DISPLAY_MODES = ['used', 'remaining'] as const
export type QuotaDisplay = (typeof QUOTA_DISPLAY_MODES)[number]
export const DEFAULT_QUOTA_DISPLAY: QuotaDisplay = 'remaining'

export interface AcpConfigOption {
  id: string
  name?: string
  category?: string
  type?: string
  currentValue?: string
  options?: { value: string; name?: string; description?: string }[]
}

export interface AcpTierInfo {
  id?: string
  name?: string
  upgradeUri?: string
}

export interface AcpInitializeResult {
  protocolVersion?: number
  agentInfo?: { name?: string; version?: string }
  agentCapabilities?: {
    loadSession?: boolean
    sessionCapabilities?: {
      load?: unknown
      resume?: unknown
    }
  }
}

export interface AcpNewSessionResult {
  sessionId: string
  configOptions?: AcpConfigOption[]
  models?: {
    availableModels?: { modelId: string; name?: string }[]
    currentModelId?: string
  }
  _meta?: { antigravity?: { tier?: AcpTierInfo } }
}

export interface AcpUsage {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  thoughtTokens?: number
  totalTokens?: number
}

export interface AcpPromptResult {
  stopReason: string
  usage?: AcpUsage
}

export interface AcpSessionUpdate {
  sessionUpdate: string
  content?: { type: string; text?: string } | unknown[]
  toolCallId?: string
  name?: string
  title?: string
  status?: string
  kind?: string
  args?: Record<string, unknown>
  rawInput?: unknown
  rawOutput?: unknown
  locations?: { path?: string; line?: number }[]
  configOptions?: AcpConfigOption[]
  used?: number
  size?: number
  [key: string]: unknown
}

export interface AcpPermissionRequest {
  sessionId: string
  toolCall?: {
    toolCallId?: string
    name?: string
    title?: string
    kind?: string
    rawInput?: unknown
    locations?: { path?: string }[]
  }
  options: { optionId: string; name?: string; kind: string }[]
}

export type AcpPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' }

export interface ElicitationPropertySchema {
  type?: string
  title?: string
  description?: string
  oneOf?: { const: string; title: string }[]
  enum?: string[]
  default?: unknown
}

export interface AcpElicitationRequest {
  sessionId: string
  toolCallId?: string
  mode?: 'form' | 'url' | string
  message?: string
  url?: string
  requestedSchema?: {
    type?: string
    properties?: Record<string, ElicitationPropertySchema>
    required?: string[]
  }
}

export type AcpElicitationResult =
  | { action: 'accept'; content: Record<string, unknown> }
  | { action: 'decline' }
  | { action: 'cancel' }

export interface ToolCallRecord {
  id: string
  name: string
  title: string
  kind?: string
  /**
   * Tool lifecycle status. `cancelled` and `interrupted` are the precise
   * terminal states used by API v2; the legacy `toolCalls` payload maps them
   * to `failed` when handed to older consumers.
   */
  status: ToolStatus
  argsSummary?: string
  rawArgs?: Record<string, unknown>
  locations?: string[]
  outputText?: string
  exitCode?: number
  durationMs?: number
  isError?: boolean
}

export interface ToolsEntryData {
  modelId: string
  mode: AgyMode
  toolCalls: ToolCallRecord[]
  durationMs?: number
  /** API v2 canonical request snapshot (absent on legacy records without `ui`). */
  ui?: UiHistoryV2
}

// ---------------------------------------------------------------------------
// AGY Native <-> Visor UI API v2.
// Structural contract only: types/interfaces, no enums (erasableSyntaxOnly).
// ---------------------------------------------------------------------------

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json }
export type ToolStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
export type RequestOutcome =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'unknown'
export type Phase =
  | 'connecting'
  | 'thinking'
  | 'executing'
  | 'writing'
  | 'waiting_permission'
  | 'waiting_answer'
  | 'cancelling'
  | 'idle'
export type CloseReason =
  | 'released'
  | 'scope_changed'
  | 'provider_reload'
  | 'consumer_error'
  | 'superseded'

export interface ToolSnapshot {
  toolCallId: string
  order: number
  /** Logical tool group segment within the request (>= 0, locked on first creation). */
  segment: number
  /** Index of the last assistant content block when this tool was first created (>= -1, locked). */
  afterContentIndex: number
  toolName: string
  rawName?: string
  args: { [key: string]: Json }
  status: ToolStatus
  outputText?: string
  outputTruncated?: boolean
  exitCode?: number
  observedStartAt?: number
  endedAt?: number
  durationMs?: number
  argsSummary?: string
}

export interface RequestSnapshot {
  requestId: string
  boundaryEntryId: string | null
  revision: number
  outcome: RequestOutcome
  phase: Phase
  phaseDetail?: string
  startedAt?: number
  endedAt?: number
  tools: readonly ToolSnapshot[]
}

export interface LiveSnapshot {
  apiVersion: 2
  generation: string
  sessionKey: string
  scopeKey: string
  sequence: number
  requests: readonly RequestSnapshot[]
}

export interface RequestEvent {
  apiVersion: 2
  generation: string
  sessionKey: string
  scopeKey: string
  sequence: number
  request: RequestSnapshot
}

export interface HistoryEnvelope {
  id: string
  customType: string
  data: unknown
}

export type HistoryResult =
  | { kind: 'supported'; request: RequestSnapshot; legacy: boolean }
  | { kind: 'unsupported'; reason: 'version' | 'malformed' | 'type' }

export interface PresentationConnection {
  snapshot: LiveSnapshot
  claim(): boolean
  close(): void
}

export interface NativeUiApi {
  apiVersion: 2
  generation: string
  connect(options: {
    sessionKey: string
    onRequest(event: RequestEvent): void
    onClose(reason: CloseReason): void
  }): PresentationConnection | undefined
  decodeHistory(entry: HistoryEnvelope): HistoryResult
}

export interface DiscoverRequest {
  apiVersion: 2
  accept(api: NativeUiApi): void
}

export interface ReadyNotice {
  apiVersion: 2
  generation: string
  sessionKey: string
  scopeKey: string
}

export interface ContractFixture {
  fixtureVersion: 2
  name: string
  initial: LiveSnapshot
  events: readonly RequestEvent[]
  history: readonly HistoryEnvelope[]
  expectedRequests: readonly RequestSnapshot[]
  expectedHistory: readonly HistoryResult[]
}

export interface UiHistoryV2 {
  apiVersion: 2
  request: RequestSnapshot
}

export interface SessionStateEntryData {
  active: boolean
  modelId?: string
  mode?: AgyMode
  effort?: Effort
  acpSessionId?: string
}
