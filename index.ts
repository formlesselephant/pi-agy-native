/**
 * Pi Coding Agent extension bridging standard `agy acp` directly into Pi's TUI.
 *
 * Keeps AGY's official prompt, rules, plugins, and built-in tools intact while
 * rendering streaming thinking, tool calls, Markdown replies, permissions,
 * `rpiv-ask-user-question` prompts, local images, and dual-window quota status
 * inside a single Pi terminal.
 * @module pi-agy-native
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from '@earendil-works/pi-ai'
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ProviderConfig,
  type SessionInfo,
} from '@earendil-works/pi-coding-agent'
import {
  AcpClient,
  readAgyVersion,
  resolveAgyBinary,
  runCommandOutput,
  type AcpSessionListener,
  type CommandRunner,
} from './src/acp-client.ts'
import { ModelCatalog } from './src/catalog.ts'
import { AgyModelDirectory, buildAcpModelSelections, listAgyModelFamilies, parseAgyModelsOutput } from './src/model-directory.ts'
import { matchAgyModels, pickAgyModel } from './src/model-picker.ts'
import {
  DEFAULT_AGY_MODE,
  DEFAULT_AGY_MODEL_ID,
  DEFAULT_EFFORT,
  PROVIDER_ID,
  PROVIDER_NAME,
  QUOTA_TTL_MS,
  asAgyMode,
  asEffort,
  asQuotaDisplay,
  asToolPermission,
  defaultNativeCacheDir,
  readAgyToolPermission,
  readQuotaDisplayPreference,
  writeAgyToolPermission,
  writeQuotaDisplayPreference,
} from './src/config.ts'
import { promptElicitation } from './src/elicitation.ts'
import {
  formatAgyHelp,
  formatNativeStatus,
  formatQuota,
  formatQuotaStatus,
} from './src/format.ts'
import { collectInputImages } from './src/input-images.ts'
import { promptPermission } from './src/permission.ts'
import { QuotaReader, type QuotaSnapshot } from './src/quota.ts'
import {
  AgyFooterComponent,
  TOOLS_ENTRY,
  extractToolUpdateOutput,
  formatWorkingToolMessage,
  renderToolsEntry,
} from './src/render.ts'
import {
  PI_VISOR_EXTERNAL_TOOL_CHANNEL,
  compactPersistedToolArgs,
  isAcpToolError,
  mapAcpToolName,
  normalizeAcpToolArgs,
  type ExternalToolEvent,
} from './src/tool-bridge.ts'
import {
  NativeUiBridge,
  UI_DISCOVER_CHANNEL,
  UI_READY_CHANNEL,
  TOOLS_ENTRY_CUSTOM_TYPE,
} from './src/ui-bridge.ts'
import { installUnifiedSessionListColors } from './src/session-list-patch.ts'
import {
  completeResumeArguments,
  filterAgySessions,
  formatResumeChoiceLabels,
  isAgySessionFile,
  parseAgyResumeArgs,
} from './src/resume.ts'
import {
  AGY_MODES,
  QUOTA_DISPLAY_MODES,
  TOOL_PERMISSIONS,
  type AcpConfigOption,
  type AcpNewSessionResult,
  type AcpPromptResult,
  type AcpSessionUpdate,
  type AgyMode,
  type Effort,
  type Phase,
  type QuotaDisplay,
  type RequestOutcome,
  type RequestSnapshot,
  type SessionStateEntryData,
  type ToolCallRecord,
  type ToolsEntryData,
  type ToolStatus,
} from './src/types.ts'

export { TOOLS_ENTRY, SESSION_STATE_ENTRY, PROVIDER_ID }

const SESSION_STATE_ENTRY = 'pi-agy-native-state'
const PENDING_MODE_HANDOFF_FILE = 'pending-mode-handoff.json'
const PENDING_NEW_MAX_AGE_MS = 60_000
const TURN_QUOTA_COOLDOWN_MS = 25_000
const IDLE_ACP_STOP_MS = 300_000
const AGY_SESSION_PREFIX = '[agy]'
const AGY_SESSION_PREFIX_RE = /^(?:\[agy\]|agy:)(?:\s+|$)/i
const LEGACY_TURN_ENTRY = 'pi-agy-native-turn'
const LEGACY_USER_ENTRY = 'pi-agy-native-user'

const SUBCOMMANDS = [
  { value: 'on', label: 'on', description: 'Enable AGY mode and select gemini-4-hydrogen (low)' },
  { value: 'off', label: 'off', description: 'Disable AGY mode and restore your Pi model' },
  { value: 'model', label: 'model', description: 'Pick or switch agy/* model (/agy model [id] [effort])' },
  { value: 'mode', label: 'mode', description: 'Set AGY mode: default | accept-edits | auto | plan' },
  { value: 'permission', label: 'permission', description: 'Set CLI toolPermission: always-proceed | request-review | strict | proceed-in-sandbox' },
  { value: 'quota', label: 'quota', description: 'Show quota or switch display: used | remaining' },
  { value: 'status', label: 'status', description: 'Show AGY connection, mode, and model status' },
  { value: 'new', label: 'new', description: 'Start a fresh ACP conversation session' },
  { value: 'resume', label: 'resume', description: 'Resume an AGY-only session (/agy resume [last|all|query])' },
  { value: 'stop', label: 'stop', description: 'Cancel the currently running AGY turn' },
  { value: 'reset', label: 'reset', description: 'Restart the background agy acp process' },
  { value: 'help', label: 'help', description: 'Show /agy usage and keyboard hints' },
]

export interface ExtensionDeps {
  cacheDir?: string
  userHome?: string
  resolveBinary?: () => string
  readVersion?: (binary: string) => Promise<string>
  runCommand?: CommandRunner
  createClient?: (argv: readonly string[], cwd: string) => AcpClient
  listSessions?: (
    scope: 'cwd' | 'all',
    ctx: ExtensionContext,
  ) => Promise<SessionInfo[]>
  idleStopMs?: number
  turnQuotaCooldownMs?: number
}

interface TimeInterval {
  start: number
  end: number
}

interface ActiveTurnState {
  controller: AbortController
  cancelled: boolean
  startedAt: number
  toolCalls: Map<string, ToolCallRecord>
  toolTiming: Map<string, { start: number; end?: number }>
  rawToolArgs: Map<string, Record<string, unknown>>
  interactionStack: { id: number; label: string }[]
  activePauseStart?: number
  pauseIntervals: TimeInterval[]
  nextInteractionId: number
  backgroundLabel?: string
  lastWorkingLabel?: string
  /** Stable API v2 request identity for this provider request. */
  requestId: string
  /** Entry id of the user boundary that triggered this request. */
  boundaryEntryId: string | null
  /** Current API v2 phase. */
  phase: Phase
  /** Immutable UI v2 anchors locked on first creation of each toolCallId. */
  toolAnchors: Map<string, { segment: number; afterContentIndex: number }>
  /** Current tool group segment (>= 0) assigned to the next new tool. */
  currentToolSegment: number
  /** Whether at least one new tool has already been placed in the current segment. */
  hasToolInSegment: boolean
  /** Whether a non-empty visible text block has been emitted since the last new tool. */
  sawVisibleTextAfterTool: boolean
  /** Ensures the terminal record is persisted exactly once. */
  finalizationGuard: boolean
  /** Outcome decided by the finalization guard. */
  finalOutcome?: RequestOutcome
  /** Shared finalization entry point (normal end, cancel, shutdown). */
  finalize?: (outcome: RequestOutcome, fallbackError?: string) => void
}

function mergeIntervals(intervals: readonly TimeInterval[]): TimeInterval[] {
  const valid = intervals
    .filter((i) => i.end > i.start)
    .sort((a, b) => a.start - b.start)
  if (valid.length === 0) return []
  const merged: TimeInterval[] = [{ ...valid[0] }]
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1]
    const curr = valid[i]
    if (curr.start <= prev.end) {
      prev.end = Math.max(prev.end, curr.end)
    } else {
      merged.push({ ...curr })
    }
  }
  return merged
}

function computeActiveToolsDurationMs(
  toolTiming: ReadonlyMap<string, { start: number; end?: number }>,
  pauseIntervals: readonly TimeInterval[],
  activePauseStart: number | undefined,
  endedAt: number,
): number | undefined {
  if (toolTiming.size === 0) return undefined
  const rawTools: TimeInterval[] = []
  for (const timing of toolTiming.values()) {
    rawTools.push({
      start: timing.start,
      end: Math.max(timing.start, timing.end ?? endedAt),
    })
  }
  const mergedTools = mergeIntervals(rawTools)
  const rawPauses =
    activePauseStart !== undefined
      ? [...pauseIntervals, { start: activePauseStart, end: endedAt }]
      : pauseIntervals
  const mergedPauses = mergeIntervals(rawPauses)

  let activeMs = 0
  let pIdx = 0
  for (const tool of mergedTools) {
    let span = tool.end - tool.start
    while (pIdx < mergedPauses.length && mergedPauses[pIdx].end <= tool.start) {
      pIdx++
    }
    let j = pIdx
    while (j < mergedPauses.length && mergedPauses[j].start < tool.end) {
      const overlap =
        Math.min(tool.end, mergedPauses[j].end) -
        Math.max(tool.start, mergedPauses[j].start)
      if (overlap > 0) span -= overlap
      j++
    }
    if (span > 0) activeMs += span
  }
  return Math.max(0, activeMs)
}

function summarizeArgs(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const record = args as Record<string, unknown>
  const primary =
    (typeof record.CommandLine === 'string' && record.CommandLine) ||
    (typeof record.Path === 'string' && record.Path) ||
    (typeof record.TargetFile === 'string' && record.TargetFile) ||
    (typeof record.query === 'string' && record.query)
  if (primary) {
    const clean = primary.replace(/\s+/g, ' ').trim()
    return clean.length > 140 ? `${clean.slice(0, 139)}…` : clean
  }
  const serialized = JSON.stringify(record)
  if (!serialized || serialized === '{}') return undefined
  return serialized.length > 140 ? `${serialized.slice(0, 139)}…` : serialized
}

function normalizeToolStatus(status: unknown): ToolCallRecord['status'] {
  if (status === 'completed' || status === 'failed' || status === 'pending') {
    return status
  }
  return 'in_progress'
}

function hasAgySessionPrefix(name: string): boolean {
  return AGY_SESSION_PREFIX_RE.test(name.trimStart())
}

function formatAgySessionName(raw: string, maxBodyLength?: number): string {
  const clean = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return AGY_SESSION_PREFIX
  if (hasAgySessionPrefix(clean)) return clean
  if (typeof maxBodyLength === 'number' && clean.length > maxBodyLength) {
    return `${AGY_SESSION_PREFIX} ${clean.slice(0, maxBodyLength - 1).trimEnd()}…`
  }
  return `${AGY_SESSION_PREFIX} ${clean}`
}

function extractMessageText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') {
    const trimmed = content.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text)
    }
  }
  const joined = parts.join(' ').trim()
  return joined.length > 0 ? joined : undefined
}

type SessionKind = 'empty' | 'agy' | 'pi'
type LockReason = 'pi-in-agy' | 'agy-in-pi'

interface BranchAgyInspection {
  active: boolean
  sessionKind: SessionKind
  modelId?: string
  mode?: AgyMode
  effort?: Effort
  acpSessionId?: string
  firstUserText?: string
}

/**
 * Inspect session branch entries to classify whether this branch belongs to
 * AGY, standard Pi, or an uncommitted newly-created empty session.
 */
function inspectBranchAgyState(entries: readonly unknown[]): BranchAgyInspection {
  let active = false
  let hasAgyMarker = false
  let hasNonAgyActivity = false
  let explicitInactive = false
  let modelId: string | undefined
  let mode: AgyMode | undefined
  let effort: Effort | undefined
  let acpSessionId: string | undefined
  let firstUserText: string | undefined

  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== 'object') continue
    const entry = rawEntry as Record<string, unknown>

    if (entry.type === 'model_change') {
      const provider = entry.provider
      const nextModelId =
        typeof entry.modelId === 'string' ? entry.modelId : undefined
      if (provider === PROVIDER_ID) {
        active = true
        explicitInactive = false
        if (nextModelId) modelId = nextModelId
      } else if (typeof provider === 'string') {
        active = false
      }
      continue
    }

    if (entry.type === 'thinking_level_change' && active) {
      const nextEffort = asEffort(
        typeof entry.thinkingLevel === 'string' ? entry.thinkingLevel : undefined,
      )
      if (nextEffort) effort = nextEffort
      continue
    }

    if (entry.type === 'message') {
      const msg = entry.message as { role?: unknown; provider?: unknown } | undefined
      if (msg?.role === 'user') {
        hasNonAgyActivity = true
        if (!firstUserText) {
          firstUserText = extractMessageText(msg)
        }
      } else if (msg?.role === 'assistant') {
        if (msg.provider === PROVIDER_ID) {
          hasAgyMarker = true
        } else {
          hasNonAgyActivity = true
        }
      } else if (
        msg?.role === 'toolResult' ||
        msg?.role === 'bashExecution' ||
        msg?.role === 'compactionSummary' ||
        msg?.role === 'branchSummary'
      ) {
        hasNonAgyActivity = true
      }
      continue
    }

    if (entry.type === 'custom') {
      const customType = entry.customType
      const data =
        entry.data && typeof entry.data === 'object'
          ? (entry.data as Record<string, unknown>)
          : undefined

      if (customType === SESSION_STATE_ENTRY && data) {
        if (typeof data.active === 'boolean') {
          active = data.active
          explicitInactive = !data.active
          if (data.active) hasAgyMarker = true
        }
        if (typeof data.modelId === 'string' && data.modelId.length > 0) {
          modelId = data.modelId
        }
        const parsedMode = asAgyMode(
          typeof data.mode === 'string' ? data.mode : undefined,
        )
        if (parsedMode) mode = parsedMode
        const parsedEffort = asEffort(
          typeof data.effort === 'string' ? data.effort : undefined,
        )
        if (parsedEffort) effort = parsedEffort
        if (typeof data.acpSessionId === 'string') {
          acpSessionId =
            data.acpSessionId.length > 0 ? data.acpSessionId : undefined
        }
        continue
      }

      if (
        customType === TOOLS_ENTRY ||
        customType === LEGACY_TURN_ENTRY ||
        customType === LEGACY_USER_ENTRY
      ) {
        active = true
        explicitInactive = false
        hasAgyMarker = true
        if (data) {
          if (typeof data.modelId === 'string' && data.modelId.length > 0) {
            modelId = data.modelId
          }
          const parsedMode = asAgyMode(
            typeof data.mode === 'string' ? data.mode : undefined,
          )
          if (parsedMode) mode = parsedMode
          const parsedEffort = asEffort(
            typeof data.effort === 'string' ? data.effort : undefined,
          )
          if (parsedEffort) effort = parsedEffort
        }
        continue
      }

      if (typeof customType === 'string' && customType.length > 0) {
        hasNonAgyActivity = true
      }
    }
  }

  let sessionKind: SessionKind = 'empty'
  if (explicitInactive) {
    sessionKind = 'pi'
  } else if (hasAgyMarker || active) {
    sessionKind = 'agy'
  } else if (hasNonAgyActivity) {
    sessionKind = 'pi'
  }

  return { active, sessionKind, modelId, mode, effort, acpSessionId, firstUserText }
}

interface PendingModeHandoff extends SessionStateEntryData {
  desiredMode: 'agy' | 'pi'
  at: number
}

function writeModeHandoff(
  cacheDir: string,
  state: Omit<PendingModeHandoff, 'at'>,
): void {
  try {
    mkdirSync(cacheDir, { recursive: true })
    const payload: PendingModeHandoff = { ...state, at: Date.now() }
    writeFileSync(
      join(cacheDir, PENDING_MODE_HANDOFF_FILE),
      JSON.stringify(payload),
      'utf8',
    )
  } catch {
    // Best-effort handoff only.
  }
}

function clearModeHandoff(cacheDir: string): void {
  try {
    rmSync(join(cacheDir, PENDING_MODE_HANDOFF_FILE), { force: true })
  } catch {
    // Ignore missing/unwritable file.
  }
}

function consumeModeHandoff(
  cacheDir: string,
): (SessionStateEntryData & { desiredMode: 'agy' | 'pi' }) | undefined {
  const filePath = join(cacheDir, PENDING_MODE_HANDOFF_FILE)
  try {
    const raw = readFileSync(filePath, 'utf8')
    clearModeHandoff(cacheDir)
    const parsed = JSON.parse(raw) as Partial<PendingModeHandoff>
    if (
      !parsed ||
      (parsed.desiredMode !== 'agy' && parsed.desiredMode !== 'pi') ||
      typeof parsed.at !== 'number' ||
      Date.now() - parsed.at > PENDING_NEW_MAX_AGE_MS
    ) {
      return undefined
    }
    return {
      desiredMode: parsed.desiredMode,
      active: parsed.desiredMode === 'agy',
      ...(typeof parsed.modelId === 'string' && parsed.modelId.length > 0
        ? { modelId: parsed.modelId }
        : {}),
      ...(asAgyMode(parsed.mode) ? { mode: asAgyMode(parsed.mode) } : {}),
      ...(asEffort(parsed.effort) ? { effort: asEffort(parsed.effort) } : {}),
    }
  } catch {
    clearModeHandoff(cacheDir)
    return undefined
  }
}

export default function registerAgyNativeExtension(
  pi: ExtensionAPI,
  deps: ExtensionDeps = {},
): void {
  const cacheDir = deps.cacheDir ?? defaultNativeCacheDir()
  const catalog = new ModelCatalog(join(cacheDir, 'catalog.json'))
  const getSettings = () => pi.getSettings?.()

  let agyActive = false
  let desiredAgyMode = false
  let lockReason: LockReason | undefined
  let lastBranchInspection: BranchAgyInspection | undefined
  let pendingModeSwitch: 'agy' | 'pi' | undefined
  let sessionDisposed = false
  let latestUiCtx: ExtensionContext | undefined
  let previousNonAgyModel: { provider: string; id: string } | undefined
  let previousThinkingLevel: ExtensionContext['thinkingLevel'] | undefined
  let lastAgyModelId: string | undefined
  let lastAgyEffort: Effort | undefined
  let activeMode: AgyMode = DEFAULT_AGY_MODE
  let footerTui: { requestRender(): void } | undefined
  let resolvedBinary: string | undefined
  let resolvedVersion: string | undefined

  let acpClient: AcpClient | undefined
  let connectPromise: Promise<{ client: AcpClient; sessionId: string }> | undefined
  let activeSessionId: string | undefined
  let activeSessionCwd: string | undefined
  let desiredAcpSessionId: string | undefined
  let persistedAcpSessionId: string | undefined
  let idleStopTimer: ReturnType<typeof setTimeout> | undefined
  let syncedModelId: string | undefined
  let syncedEffort: Effort | undefined
  let syncedMode: AgyMode | undefined
  let activeTurn: ActiveTurnState | undefined
  let clientEpoch = 0
  let uiEpoch = 0
  let quotaRefreshing = false
  let isUpdatingSessionName = false
  let isSyncingSelection = false
  let configSyncChain: Promise<unknown> = Promise.resolve()

  const applyAgySessionName = (name: string): void => {
    if (typeof pi.setSessionName !== 'function') return
    isUpdatingSessionName = true
    try {
      pi.setSessionName(name)
    } finally {
      isUpdatingSessionName = false
    }
  }

  const ensureAgySessionName = (
    ctx: ExtensionContext,
    fallbackText?: string,
  ): void => {
    const current =
      pi.getSessionName?.() ?? ctx.sessionManager?.getSessionName?.()
    if (typeof current === 'string' && current.trim().length > 0) {
      if (!hasAgySessionPrefix(current)) {
        applyAgySessionName(formatAgySessionName(current))
      }
      return
    }
    if (typeof fallbackText === 'string' && fallbackText.trim().length > 0) {
      applyAgySessionName(formatAgySessionName(fallbackText, 60))
    }
  }

  const persistSessionState = (
    ctx: ExtensionContext | undefined,
    active: boolean,
    options: { acpSessionIdOverride?: string } = {},
  ): void => {
    if (sessionDisposed) return
    let effort: Effort | undefined
    try {
      effort = active ? asEffort(ctx?.thinkingLevel) : undefined
    } catch {
      effort = active ? lastAgyEffort : undefined
    }
    const resolvedAcpId =
      options.acpSessionIdOverride !== undefined
        ? options.acpSessionIdOverride
        : desiredAcpSessionId
    const payload: SessionStateEntryData = {
      active,
      mode: activeMode,
      ...(lastAgyModelId ? { modelId: lastAgyModelId } : {}),
      ...(effort ? { effort } : {}),
      ...(resolvedAcpId !== undefined ? { acpSessionId: resolvedAcpId } : {}),
    }
    pi.appendEntry(SESSION_STATE_ENTRY, payload)
    if (resolvedAcpId !== undefined) {
      persistedAcpSessionId = resolvedAcpId.length > 0 ? resolvedAcpId : undefined
    }
  }

  /**
   * API v2 presentation bridge. The consumer owns the Working row and the
   * legacy event channel while it holds a valid claim for the active scope.
   */
  const uiBridge = new NativeUiBridge({
    generation: `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    hooks: {
      onClaimAcquired: () => {
        // The consumer now owns the Working row: clear Native's own status.
        try {
          latestUiCtx?.ui?.setWorkingMessage?.(undefined)
        } catch {
          // Ignore stale ExtensionContext.
        }
      },
      onClaimReleased: () => {
        // Ownership returned to Native: restore the current base status.
        if (sessionDisposed) return
        try {
          const turn = activeTurn
          const label = turn
            ? (turn.interactionStack.at(-1)?.label ?? turn.backgroundLabel)
            : undefined
          latestUiCtx?.ui?.setWorkingMessage?.(label)
        } catch {
          // Ignore stale ExtensionContext.
        }
      },
    },
  })

  const currentSessionKey = (): string | undefined => {
    try {
      const id = latestUiCtx?.sessionManager?.getSessionId?.()
      return typeof id === 'string' && id.length > 0 ? id : undefined
    } catch {
      return undefined
    }
  }

  /** Synchronously announce that the API v2 service is ready. */
  const emitUiReady = (): void => {
    const sessionKey = currentSessionKey()
    if (!sessionKey) return
    uiBridge.setSession(sessionKey)
    try {
      pi.events?.emit(UI_READY_CHANNEL, {
        apiVersion: 2,
        generation: uiBridge.generation,
        sessionKey,
        scopeKey: uiBridge.currentScopeKey,
      })
    } catch {
      // Ignore EventBus listener failures.
    }
  }

  // Synchronous discovery: the consumer receives the API reference before
  // `emit()` returns, so it can connect and claim in the same tick.
  pi.events?.on(UI_DISCOVER_CHANNEL, (payload: unknown) => {
    // Bind the active session before handing out the API so `connect()` can
    // match the consumer's session key synchronously.
    const sessionKey = currentSessionKey()
    if (sessionKey) uiBridge.setSession(sessionKey)
    uiBridge.handleDiscover(payload)
  })

  const setWorkingStatus = (message?: string): void => {
    if (sessionDisposed) return
    // A Visor consumer holding the presentation claim owns the Working row.
    if (uiBridge.claimed) return
    try {
      if (
        latestUiCtx?.hasUI &&
        typeof latestUiCtx.ui.setWorkingMessage === 'function'
      ) {
        latestUiCtx.ui.setWorkingMessage(message)
      }
    } catch {
      // Ignore stale ExtensionContext after session disposal/replacement.
    }
  }

  const syncWorkingStatus = (turn: ActiveTurnState): void => {
    const target = turn.interactionStack.at(-1)?.label ?? turn.backgroundLabel
    if (!target || turn.lastWorkingLabel === target) return
    turn.lastWorkingLabel = target
    setWorkingStatus(target)
  }

  const updateTurnWorkingStatus = (
    turn: ActiveTurnState,
    message: string,
  ): void => {
    turn.backgroundLabel = message
    syncWorkingStatus(turn)
  }

  const pushTurnInteraction = (turn: ActiveTurnState, label: string): number => {
    const id = ++turn.nextInteractionId
    if (turn.interactionStack.length === 0) {
      turn.activePauseStart = Date.now()
    }
    turn.interactionStack.push({ id, label })
    syncWorkingStatus(turn)
    return id
  }

  const popTurnInteraction = (turn: ActiveTurnState, id: number): void => {
    const idx = turn.interactionStack.findIndex((item) => item.id === id)
    if (idx !== -1) {
      turn.interactionStack.splice(idx, 1)
    }
    if (turn.interactionStack.length === 0 && turn.activePauseStart !== undefined) {
      turn.pauseIntervals.push({
        start: turn.activePauseStart,
        end: Date.now(),
      })
      turn.activePauseStart = undefined
    }
    syncWorkingStatus(turn)
  }

  const getBinary = (): string => {
    resolvedBinary ??= deps.resolveBinary
      ? deps.resolveBinary()
      : resolveAgyBinary()
    return resolvedBinary
  }

  const runCmd: CommandRunner = deps.runCommand ?? runCommandOutput
  const modelDirectory = new AgyModelDirectory()
  let modelSelectionEvidence: {
    client: AcpClient
    sessionId: string
    targets: ReturnType<typeof buildAcpModelSelections>
  } | undefined
  const acpModelTargets = () => modelSelectionEvidence &&
    modelSelectionEvidence.client === acpClient && modelSelectionEvidence.sessionId === activeSessionId
      ? modelSelectionEvidence.targets
      : new Map<string, never>()
  let modelRefreshEpoch = 0
  let pendingModelRefresh: Promise<boolean> | undefined

  const invalidateModelRefresh = (): void => {
    modelRefreshEpoch++
    pendingModelRefresh = undefined
  }

  // The boolean reports whether the initiating context is still current.
  const refreshModelDirectory = (ctx: ExtensionContext): Promise<boolean> => {
    if (sessionDisposed || !agyActive) return Promise.resolve(false)
    if (pendingModelRefresh) return pendingModelRefresh
    const epoch = modelRefreshEpoch
    const isCurrent = () => epoch === modelRefreshEpoch && !sessionDisposed && agyActive
    const task = Promise.resolve().then(async () => {
      if (!isCurrent()) return false
      if (ctx.hasUI) ctx.ui.notify('Refreshing AGY models…', 'info')
      let listings
      try {
        const result = await runCmd([getBinary(), 'models'], 25_000)
        if (result.code === 0) listings = parseAgyModelsOutput(result.stdout)
      } catch {
        // Keep the prior directory on timeout, startup or transport failure.
      }
      if (!isCurrent()) return false
      if (modelDirectory.replace(listings)) {
        if (ctx.hasUI) ctx.ui.notify('AGY model list refreshed.', 'info')
      } else if (ctx.hasUI) {
        ctx.ui.notify(modelDirectory.snapshot === undefined
          ? 'Could not refresh the AGY model list. No verified list is available.'
          : 'Could not refresh the AGY model list. Keeping the last successful list.', 'warning')
      }
      return true
    }).finally(() => {
      if (pendingModelRefresh === task) pendingModelRefresh = undefined
    })
    pendingModelRefresh = task
    return task
  }

  const quotaReader = new QuotaReader(getBinary, runCmd, QUOTA_TTL_MS)
  let quotaDisplay: QuotaDisplay | undefined
  const getQuotaDisplay = (): QuotaDisplay => {
    quotaDisplay ??= readQuotaDisplayPreference(cacheDir)
    return quotaDisplay
  }

  const registerAgyProvider = (): void => {
    const config: ProviderConfig = {
      name: PROVIDER_NAME,
      api: 'agy-native',
      baseUrl: 'acp://local',
      apiKey: 'local-agy',
      // Provide an OAuth adapter alongside apiKey so Pi accepts pre-existing
      // `agy` OAuth credentials in ~/.pi/agent/auth.json as well as fresh setups.
      oauth: {
        name: 'Antigravity CLI',
        isSubscription: true,
        login: async () => ({
          access: 'local-agy',
          refresh: 'local-agy',
          expires: Date.now() + 86_400_000,
        }),
        refreshToken: async (cred) => ({
          ...cred,
          expires: Date.now() + 86_400_000,
        }),
        getApiKey: () => 'local-agy',
      },
      models: catalog.toProviderModels(),
      streamSimple: (model, context, options) =>
        streamAgyTurn(model, context, options),
    }
    pi.registerProvider(PROVIDER_ID, config)
  }

  const clearQuotaStatus = (ctx?: ExtensionContext): void => {
    uiEpoch++
    if (sessionDisposed) return
    try {
      if (ctx?.hasUI) {
        ctx.ui.setStatus(PROVIDER_ID, undefined)
        footerTui?.requestRender()
      }
    } catch {
      // Ignore stale ExtensionContext.
    }
  }

  const installAgyFooter = (ctx: ExtensionContext): void => {
    if (sessionDisposed || !ctx.hasUI || typeof ctx.ui.setFooter !== 'function') {
      return
    }
    ctx.ui.setFooter((tui, theme, footerData) => {
      footerTui = tui
      const comp = new AgyFooterComponent(
        tui,
        theme,
        footerData,
        ctx,
        () => activeMode,
      )
      return {
        render: (w: number) => comp.render(w),
        invalidate: () => comp.invalidate(),
        dispose: () => {
          if (footerTui === tui) footerTui = undefined
          comp.dispose()
        },
      }
    })
  }

  const clearAgyFooter = (ctx?: ExtensionContext): void => {
    footerTui = undefined
    if (sessionDisposed) return
    try {
      if (ctx?.hasUI && typeof ctx.ui.setFooter === 'function') {
        ctx.ui.setFooter(undefined)
      }
    } catch {
      // Ignore stale ExtensionContext.
    }
  }

  const renderQuotaStatus = (
    ctx: ExtensionContext,
    snapshot?: QuotaSnapshot,
    model = ctx.model,
  ): void => {
    if (sessionDisposed || !ctx.hasUI) return
    if (!agyActive || model?.provider !== PROVIDER_ID) {
      clearQuotaStatus(ctx)
      return
    }
    ctx.ui.setStatus(
      PROVIDER_ID,
      formatQuotaStatus(snapshot, model, getQuotaDisplay()),
    )
    footerTui?.requestRender()
  }

  const refreshQuotaInBackground = (
    ctx: ExtensionContext,
    options: { force?: boolean; cooldownMs?: number } = {},
  ): void => {
    if (sessionDisposed || !ctx.hasUI || !agyActive) return
    let activeModel: ExtensionContext['model']
    try {
      activeModel = ctx.model
    } catch {
      return
    }
    if (activeModel?.provider !== PROVIDER_ID) return
    const fresh = options.force
      ? undefined
      : quotaReader.peek(options.cooldownMs)
    if (fresh) {
      try {
        renderQuotaStatus(ctx, fresh, activeModel)
      } catch {
        // Ignore stale ExtensionContext.
      }
      return
    }
    try {
      renderQuotaStatus(ctx, undefined, activeModel)
    } catch {
      return
    }
    if (quotaRefreshing) return
    const epoch = uiEpoch
    quotaRefreshing = true
    const fetchPromise =
      options.cooldownMs !== undefined && !options.force
        ? quotaReader.readWithCooldown(options.cooldownMs)
        : quotaReader.read(options.force ?? false)
    void fetchPromise
      .then((snapshot) => {
        if (sessionDisposed || epoch !== uiEpoch) return
        try {
          renderQuotaStatus(ctx, snapshot, ctx.model)
        } catch {
          // Ignore stale ExtensionContext if session was replaced mid-refresh.
        }
      })
      .finally(() => {
        quotaRefreshing = false
      })
  }

  const alignAgyThinkingLevel = (
    modelId: string,
    desiredLevel: string | undefined,
    currentLevel: string | undefined = desiredLevel,
  ): Effort | undefined => {
    const resolved = catalog.resolveTarget(modelId, desiredLevel, DEFAULT_EFFORT)
    if (
      resolved.effort &&
      resolved.effort !== currentLevel &&
      typeof pi.setThinkingLevel === 'function'
    ) {
      isSyncingSelection = true
      try {
        pi.setThinkingLevel(resolved.effort)
      } finally {
        isSyncingSelection = false
      }
    }
    return resolved.effort ?? asEffort(desiredLevel)
  }

  const syncConfigIfNeeded = (
    client: AcpClient,
    sessionId: string,
    piModelId: string,
    thinkingLevel: string | undefined,
  ): Promise<{ familyId: string; effort: Effort }> => {
    const run = async (): Promise<{ familyId: string; effort: Effort }> => {
      const resolved = catalog.resolveTarget(
        piModelId,
        thinkingLevel,
        DEFAULT_EFFORT,
      )
      const targetEffort = resolved.effort
      const effort = targetEffort ?? DEFAULT_EFFORT
      if (!client.alive || activeSessionId !== sessionId) {
        return { familyId: resolved.familyId, effort }
      }
      const targetMode = activeMode
      const syncModelAndEffort = async (): Promise<void> => {
        if (syncedModelId !== resolved.familyId) {
          const options = await client.setConfigOption(
            sessionId,
            'model',
            resolved.familyId,
          )
          if (catalog.observe(options) && agyActive) registerAgyProvider()
          syncedModelId = resolved.familyId
          // Changing model can reset server-side thought_level; re-sync effort after.
          syncedEffort = undefined
        }
        if (targetEffort !== undefined && syncedEffort !== targetEffort) {
          await client.setConfigOption(sessionId, 'thought_level', targetEffort)
          syncedEffort = targetEffort
        }
      }
      const syncMode = async (): Promise<void> => {
        if (syncedMode !== targetMode) {
          await client.setConfigOption(sessionId, 'mode', targetMode)
          syncedMode = targetMode
        }
      }
      await Promise.all([syncModelAndEffort(), syncMode()])
      return { familyId: resolved.familyId, effort }
    }
    const next = configSyncChain.catch(() => {}).then(run)
    configSyncChain = next.catch(() => {})
    return next
  }

  const syncIdleAcpConfig = async (ctx: ExtensionContext): Promise<void> => {
    if (
      sessionDisposed ||
      !agyActive ||
      activeTurn ||
      !activeSessionId ||
      !acpClient?.alive
    ) {
      return
    }
    let modelId = lastAgyModelId
    let thinking: string | undefined = lastAgyEffort
    try {
      if (ctx.model?.provider === PROVIDER_ID) modelId = ctx.model.id
      if (ctx.thinkingLevel) thinking = ctx.thinkingLevel
    } catch {
      return
    }
    if (!modelId) return
    try {
      await syncConfigIfNeeded(acpClient, activeSessionId, modelId, thinking)
    } catch {
      // Lazy re-sync on the next turn will surface any persistent transport error.
    }
  }

  const warmUpClientAndConfig = (ctx: ExtensionContext): Promise<void> => {
    const epoch = clientEpoch
    const cwd = ctx.cwd ?? process.cwd()
    return ensureClientAndSession(cwd, { onUpdate: () => {} })
      .then(async () => {
        if (sessionDisposed || clientEpoch !== epoch || !agyActive || activeTurn) {
          return
        }
        await syncIdleAcpConfig(ctx)
      })
      .catch(() => {
        // Lazy connection/config sync will surface any error cleanly on the next turn.
      })
  }

  const clearIdleStopTimer = (): void => {
    if (idleStopTimer !== undefined) {
      clearTimeout(idleStopTimer)
      idleStopTimer = undefined
    }
  }

  const scheduleIdleStop = (): void => {
    clearIdleStopTimer()
    if (!acpClient || agyActive) return
    const delayMs = deps.idleStopMs ?? IDLE_ACP_STOP_MS
    idleStopTimer = setTimeout(() => {
      idleStopTimer = undefined
      if (!agyActive && !activeTurn) {
        stopAcpClient()
      }
    }, Math.max(0, delayMs))
    idleStopTimer.unref?.()
  }

  const resetAcpSession = async (): Promise<void> => {
    const oldSession = activeSessionId
    activeSessionId = undefined
    activeSessionCwd = undefined
    desiredAcpSessionId = undefined
    syncedModelId = undefined
    syncedEffort = undefined
    syncedMode = undefined
    if (oldSession && acpClient?.alive) {
      await acpClient.closeSession(oldSession)
    }
  }

  const stopAcpClient = (): void => {
    clearIdleStopTimer()
    clientEpoch++
    connectPromise = undefined
    activeSessionId = undefined
    activeSessionCwd = undefined
    syncedModelId = undefined
    syncedEffort = undefined
    syncedMode = undefined
    acpClient?.stop()
    acpClient = undefined
  }

  const ensureClientAndSession = async (
    cwd: string,
    listener: AcpSessionListener,
  ): Promise<{ client: AcpClient; sessionId: string }> => {
    if (connectPromise) {
      const joined = await connectPromise
      if (activeSessionCwd === cwd && joined.client.alive) {
        joined.client.setSessionListener(joined.sessionId, listener)
        return joined
      }
    }
    clearIdleStopTimer()
    const startEpoch = clientEpoch
    const task = (async (): Promise<{ client: AcpClient; sessionId: string }> => {
      if (acpClient && !acpClient.alive) {
        stopAcpClient()
      }
      if (!acpClient) {
        const binary = getBinary()
        const argv = [binary, 'acp', '--disable-telemetry']
        const client = deps.createClient
          ? deps.createClient(argv, cwd)
          : new AcpClient({ argv, cwd })
        client.onExit(() => {
          if (acpClient === client) {
            acpClient = undefined
            activeSessionId = undefined
            activeSessionCwd = undefined
            syncedModelId = undefined
            syncedEffort = undefined
            syncedMode = undefined
          }
        })
        await client.start()
        if (clientEpoch !== startEpoch) {
          client.stop()
          throw new Error('AGY ACP startup cancelled')
        }
        acpClient = client
        if (!resolvedVersion && client.agentVersion) {
          resolvedVersion = client.agentVersion
        }
      }

      if (activeSessionId && activeSessionCwd !== cwd) {
        await resetAcpSession()
      }

      if (!activeSessionId) {
        const resumeId = desiredAcpSessionId
        const supportsLoad =
          typeof acpClient.loadSession === 'function' &&
          (acpClient.canLoadSession ?? true)
        let created: AcpNewSessionResult | undefined
        if (resumeId && supportsLoad) {
          try {
            created = await acpClient.loadSession(resumeId, cwd, listener)
          } catch {
            // Fall back to a fresh ACP session when stored sessionId is no longer loadable.
            desiredAcpSessionId = undefined
            persistedAcpSessionId = undefined
          }
        }
        if (!created) {
          created = await acpClient.newSession(cwd, listener)
        }
        if (clientEpoch !== startEpoch) {
          acpClient?.stop()
          acpClient = undefined
          throw new Error('AGY ACP session startup cancelled')
        }
        activeSessionId = created.sessionId
        modelSelectionEvidence = {
          client: acpClient,
          sessionId: created.sessionId,
          targets: buildAcpModelSelections(created),
        }
        activeSessionCwd = cwd
        desiredAcpSessionId = created.sessionId
        syncedModelId = created.configOptions?.find(
          (o) => o.id === 'model' || o.category === 'model',
        )?.currentValue
        syncedEffort = created.configOptions?.find(
          (o) => o.id === 'thought_level' || o.category === 'thought_level',
        )?.currentValue as Effort | undefined
        syncedMode =
          asAgyMode(
            created.configOptions?.find(
              (o) => o.id === 'mode' || o.category === 'mode',
            )?.currentValue,
          ) ?? 'default'

        const catalogChanged = catalog.observe(
          created.configOptions,
          created.models?.availableModels,
          created._meta?.antigravity?.tier,
        )
        if (catalogChanged && agyActive) registerAgyProvider()
        if (
          agyActive &&
          !sessionDisposed &&
          created.sessionId &&
          created.sessionId !== persistedAcpSessionId
        ) {
          persistSessionState(latestUiCtx, true)
        }
      } else {
        acpClient.setSessionListener(activeSessionId, listener)
      }

      return { client: acpClient, sessionId: activeSessionId }
    })()

    connectPromise = task
    try {
      return await task
    } finally {
      if (connectPromise === task) connectPromise = undefined
    }
  }

  const extractLatestUserPromptBlocks = (
    messages: TranscriptContext['messages'],
  ): unknown[] | undefined => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (!msg || msg.role !== 'user') continue
      const blocks: unknown[] = []
      if (typeof msg.content === 'string') {
        if (msg.content.length > 0) {
          blocks.push({ type: 'text', text: msg.content })
        }
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') continue
          if (
            block.type === 'text' &&
            typeof block.text === 'string' &&
            block.text.length > 0
          ) {
            blocks.push({ type: 'text', text: block.text })
          } else if (
            block.type === 'image' &&
            typeof block.data === 'string' &&
            typeof block.mimeType === 'string'
          ) {
            blocks.push({
              type: 'image',
              mimeType: block.mimeType,
              data: block.data,
            })
          }
        }
      }
      return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }]
    }
    return undefined
  }

  const emitExternalTool = (
    record: ToolCallRecord,
    rawArgs: Record<string, unknown>,
    timestamp?: number,
  ): void => {
    const payload: ExternalToolEvent = {
      toolCallId: record.id,
      toolName: mapAcpToolName(record.name, record.kind),
      args: rawArgs,
      status: record.status,
      outputText: record.outputText,
      exitCode: record.exitCode,
      isError: Boolean(record.isError),
      durationMs: record.durationMs,
      timestamp,
      argsSummary: record.argsSummary,
    }
    // A Visor consumer holding the presentation claim owns the legacy
    // channel; Native must not emit the same tool twice.
    if (uiBridge.claimed) return
    try {
      pi.events?.emit(PI_VISOR_EXTERNAL_TOOL_CHANNEL, payload)
    } catch {
      // Ignore EventBus listener failures.
    }
  }

  const recordToolUpdate = (
    turn: ActiveTurnState,
    update: AcpSessionUpdate,
    afterContentIndex: number,
  ): void => {
    if (typeof update.toolCallId !== 'string' || update.toolCallId.length === 0) {
      return
    }
    const id = update.toolCallId
    const existing = turn.toolCalls.get(id)
    let anchor = turn.toolAnchors.get(id)
    if (!anchor) {
      if (turn.hasToolInSegment && turn.sawVisibleTextAfterTool) {
        turn.currentToolSegment += 1
      }
      turn.hasToolInSegment = true
      turn.sawVisibleTextAfterTool = false
      anchor = {
        segment: turn.currentToolSegment,
        afterContentIndex: Math.max(-1, afterContentIndex),
      }
      turn.toolAnchors.set(id, anchor)
    }
    const rawInput =
      update.rawInput !== null &&
      typeof update.rawInput === 'object' &&
      !Array.isArray(update.rawInput)
        ? (update.rawInput as Record<string, unknown>)
        : update.args && typeof update.args === 'object'
          ? update.args
          : undefined
    const effectiveRawInput = rawInput ?? turn.rawToolArgs.get(id)

    const { outputText, exitCode } = extractToolUpdateOutput(update)
    const locations = Array.isArray(update.locations)
      ? update.locations
          .map((loc) => loc?.path)
          .filter((p): p is string => typeof p === 'string' && p.length > 0)
      : existing?.locations
    const rawName =
      (typeof update.name === 'string' && update.name) ||
      existing?.name ||
      'tool'
    const nextKind = (typeof update.kind === 'string' && update.kind) || existing?.kind
    const nextTitle =
      (typeof update.title === 'string' && update.title) ||
      existing?.title ||
      rawName
    const finalExitCode = exitCode ?? existing?.exitCode
    let nextStatus = normalizeToolStatus(update.status ?? existing?.status)
    const isError = isAcpToolError(nextStatus, finalExitCode)
    if (isError && nextStatus === 'completed') {
      nextStatus = 'failed'
    }
    const now = Date.now()
    const timing = turn.toolTiming.get(id) ?? { start: now }
    if (nextStatus === 'completed' || nextStatus === 'failed') {
      timing.end ??= now
    } else {
      timing.end = undefined
    }
    turn.toolTiming.set(id, timing)

    const canonicalName = mapAcpToolName(rawName, nextKind)
    const titleFallback =
      nextTitle && nextTitle !== rawName && nextTitle !== 'tool'
        ? nextTitle
        : undefined
    const normalizedArgs = normalizeAcpToolArgs(
      canonicalName,
      effectiveRawInput,
      locations,
      existing?.argsSummary ?? titleFallback,
    )
    if (Object.keys(normalizedArgs).length > 0) {
      turn.rawToolArgs.set(id, normalizedArgs)
    }

    const toolDurationMs =
      timing.end !== undefined
        ? (computeActiveToolsDurationMs(
            new Map([[id, timing]]),
            turn.pauseIntervals,
            turn.activePauseStart,
            timing.end,
          ) ?? Math.max(0, timing.end - timing.start))
        : undefined

    const next: ToolCallRecord = {
      id,
      name: rawName,
      title: nextTitle,
      kind: nextKind,
      status: nextStatus,
      argsSummary: summarizeArgs(normalizedArgs) ?? existing?.argsSummary,
      rawArgs:
        Object.keys(normalizedArgs).length > 0
          ? compactPersistedToolArgs(normalizedArgs)
          : existing?.rawArgs,
      locations,
      outputText: outputText ?? existing?.outputText,
      exitCode: finalExitCode,
      durationMs: toolDurationMs ?? existing?.durationMs,
      isError,
    }
    turn.toolCalls.set(id, next)
    emitExternalTool(next, normalizedArgs, timing.start)
    uiBridge.updateTool(turn.requestId, {
      toolCallId: id,
      toolName: canonicalName,
      rawName,
      args: normalizedArgs,
      status: nextStatus as ToolStatus,
      segment: anchor.segment,
      afterContentIndex: anchor.afterContentIndex,
      ...(next.outputText !== undefined ? { outputText: next.outputText } : {}),
      ...(finalExitCode !== undefined ? { exitCode: finalExitCode } : {}),
      ...(timing.start !== undefined ? { observedStartAt: timing.start } : {}),
      ...(timing.end !== undefined ? { endedAt: timing.end } : {}),
      ...(next.durationMs !== undefined ? { durationMs: next.durationMs } : {}),
      ...(next.argsSummary !== undefined ? { argsSummary: next.argsSummary } : {}),
    })
    let done = 0
    for (const call of turn.toolCalls.values()) {
      if (call.status === 'completed' || call.status === 'failed') {
        done++
      }
    }
    updateTurnWorkingStatus(
      turn,
      formatWorkingToolMessage(next, { done, total: turn.toolCalls.size }),
    )
  }

  const cancelActiveTurn = (): boolean => {
    if (!activeTurn) return false
    activeTurn.cancelled = true
    updateTurnWorkingStatus(activeTurn, 'Cancelling AGY…')
    uiBridge.setPhase(activeTurn.requestId, 'cancelling')
    if (activeSessionId && acpClient?.alive) {
      acpClient.cancel(activeSessionId)
    }
    activeTurn.controller.abort(new Error('Cancelled by user'))
    return true
  }

  const streamAgyTurn = (
    model: Model<Api>,
    context: TranscriptContext,
    options: SimpleStreamOptions = {},
  ) => {
    const stream = createAssistantMessageEventStream()
    const message: AssistantMessage = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason: 'pending',
      content: [],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    }

    void (async () => {
      const startedAt = Date.now()
      const controller = new AbortController()
      const turn: ActiveTurnState = {
        controller,
        cancelled: false,
        startedAt,
        toolCalls: new Map(),
        toolTiming: new Map(),
        rawToolArgs: new Map(),
        interactionStack: [],
        pauseIntervals: [],
        nextInteractionId: 0,
        requestId: `agy-req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        boundaryEntryId: null,
        phase: 'connecting',
        toolAnchors: new Map(),
        currentToolSegment: 0,
        hasToolInSegment: false,
        sawVisibleTextAfterTool: false,
        finalizationGuard: false,
      }

      let openBlockIndex: number | undefined
      let openBlockKind: 'thinking' | 'text' | undefined
      let finalModel = model.id
      let outerAbortHandler: (() => void) | undefined
      let toolsFlushed = false

      /**
       * Locate the user boundary entry that triggered this request.
       * The newest `user` message or triggering `custom_message` in the
       * current branch wins.
       */
      const resolveBoundaryEntryId = (): string | null => {
        try {
          const branch = latestUiCtx?.sessionManager?.getBranch?.() ?? []
          for (let i = branch.length - 1; i >= 0; i--) {
            const entry = branch[i] as { type?: string; id?: string; message?: { role?: string }; customType?: string }
            if (!entry || typeof entry !== 'object') continue
            if (entry.type === 'message' && entry.message?.role === 'user') {
              return typeof entry.id === 'string' ? entry.id : null
            }
            if (entry.type === 'custom_message') {
              return typeof entry.id === 'string' ? entry.id : null
            }
          }
        } catch {
          // Ignore stale session manager.
        }
        return null
      }

      /**
       * Check whether the current branch already contains a persisted
       * `pi-agy-native-tools` record for this request. Used as a
       * defence-in-depth guard against duplicate terminal records.
       */
      const hasPersistedRequest = (requestId: string): boolean => {
        try {
          const branch = latestUiCtx?.sessionManager?.getBranch?.() ?? []
          for (const rawEntry of branch) {
            if (!rawEntry || typeof rawEntry !== 'object') continue
            const entry = rawEntry as {
              type?: string
              customType?: string
              data?: { ui?: { apiVersion?: number; request?: { requestId?: string } } }
            }
            if (entry.type !== 'custom' || entry.customType !== TOOLS_ENTRY_CUSTOM_TYPE) continue
            const ui = entry.data?.ui
            if (!ui || ui.apiVersion !== 2) continue
            if (ui.request?.requestId === requestId) return true
          }
        } catch {
          // Ignore stale session manager.
        }
        return false
      }

      /** Advance the API v2 phase and publish the new snapshot. */
      const syncUiPhase = (phase: Phase, phaseDetail?: string): void => {
        if (turn.phase === phase && phaseDetail === undefined) return
        turn.phase = phase
        uiBridge.setPhase(turn.requestId, phase, phaseDetail)
      }

      /**
       * Restore the phase after an interaction wait ended. A cancelled turn
       * stays in `cancelling`; an overlapping wait keeps its own
       * `waiting_*` phase; otherwise execution resumes.
       */
      const restorePhaseAfterInteraction = (state: ActiveTurnState): void => {
        if (state.cancelled) {
          syncUiPhase('cancelling')
          return
        }
        const remaining = state.interactionStack.at(-1)
        if (remaining) {
          // Another interaction is still waiting: keep the waiting phase.
          if (remaining.label.startsWith('Waiting for permission')) {
            syncUiPhase('waiting_permission')
          } else {
            syncUiPhase('waiting_answer')
          }
          return
        }
        syncUiPhase('executing')
      }

      /**
       * Single finalization guard shared by normal completion, cancellation and
       * session shutdown. The terminal `pi-agy-native-tools` record is
       * appended exactly once and the terminal event is published afterwards.
       */
      const finalizeTurn = (outcome: RequestOutcome, fallbackError?: string): void => {
        if (turn.finalizationGuard) return
        turn.finalizationGuard = true
        turn.finalOutcome = outcome
        const endedAt = Date.now()

        // 1. Close any open stream block (thinking/text) before settling.
        closeOpenBlock()

        // 2. Settle unfinished tools into their precise terminal status.
        if (fallbackError !== undefined || outcome !== 'completed') {
          for (const [id, tool] of turn.toolCalls.entries()) {
            if (tool.status === 'pending' || tool.status === 'in_progress') {
              const timing = turn.toolTiming.get(id)
              if (timing) timing.end ??= endedAt
              const legacyStatus: ToolCallRecord['status'] = 'failed'
              const finalized: ToolCallRecord = {
                ...tool,
                status: legacyStatus,
                isError: true,
                outputText: tool.outputText ?? fallbackError,
                durationMs:
                  timing
                    ? (computeActiveToolsDurationMs(
                        new Map([[id, timing]]),
                        turn.pauseIntervals,
                        turn.activePauseStart,
                        endedAt,
                      ) ?? Math.max(0, endedAt - timing.start))
                    : tool.durationMs,
              }
              turn.toolCalls.set(id, finalized)
              emitExternalTool(
                finalized,
                turn.rawToolArgs.get(id) ?? finalized.rawArgs ?? {},
                timing?.start ?? endedAt,
              )
            }
          }
        }

        // 3. Settle the request snapshot (advances the revision) without
        //    publishing yet: the terminal record is persisted first.
        const settled = uiBridge.settleRequest(turn.requestId, outcome, {
          endedAt,
        })
        if (!settled) return

        // 4. Persist the terminal record exactly once.
        if (turn.toolCalls.size > 0 && !toolsFlushed && agyActive) {
          toolsFlushed = true
          const activeDurationMs = computeActiveToolsDurationMs(
            turn.toolTiming,
            turn.pauseIntervals,
            turn.activePauseStart,
            endedAt,
          )
          const entry: ToolsEntryData = {
            modelId: finalModel,
            mode: activeMode,
            toolCalls: Array.from(turn.toolCalls.values()),
            durationMs: activeDurationMs ?? endedAt - startedAt,
            ui: { apiVersion: 2, request: settled },
          }
          // Defence in depth: a partially completed previous write may have
          // already appended this request to the current branch.
          if (!hasPersistedRequest(turn.requestId)) {
            try {
              pi.appendEntry(TOOLS_ENTRY, entry)
            } catch {
              // Ignore persistence errors; the runtime event still reports state.
            }
          }
        }

        // 5. Publish the terminal event and drop the runtime cache entry.
        uiBridge.publishRequest(turn.requestId)
        uiBridge.markPersisted(turn.requestId)
      }

      // Expose the shared finalization entry point so cancellation and
      // session shutdown settle the very same turn exactly once.
      turn.finalize = finalizeTurn

      const closeOpenBlock = () => {
        if (openBlockIndex === undefined || !openBlockKind) return
        const block = message.content[openBlockIndex]
        if (openBlockKind === 'thinking' && block?.type === 'thinking') {
          stream.push({
            type: 'thinking_end',
            contentIndex: openBlockIndex,
            content: block.thinking,
            partial: message,
          })
        } else if (openBlockKind === 'text' && block?.type === 'text') {
          stream.push({
            type: 'text_end',
            contentIndex: openBlockIndex,
            content: block.text,
            partial: message,
          })
        }
        openBlockIndex = undefined
        openBlockKind = undefined
      }

      const appendStreamDelta = (
        kind: 'thinking' | 'text',
        delta: string,
      ): void => {
        if (!delta) return
        if (openBlockKind !== kind || openBlockIndex === undefined) {
          closeOpenBlock()
          const idx = message.content.length
          message.content.push(
            kind === 'thinking'
              ? { type: 'thinking', thinking: '' }
              : { type: 'text', text: '' },
          )
          openBlockIndex = idx
          openBlockKind = kind
          stream.push({
            type: kind === 'thinking' ? 'thinking_start' : 'text_start',
            contentIndex: idx,
            partial: message,
          })
        }
        const block = message.content[openBlockIndex]
        if (kind === 'thinking' && block?.type === 'thinking') {
          block.thinking += delta
          stream.push({
            type: 'thinking_delta',
            contentIndex: openBlockIndex,
            delta,
            partial: message,
          })
        } else if (kind === 'text' && block?.type === 'text') {
          block.text += delta
          if (turn.hasToolInSegment && block.text.trim().length > 0) {
            turn.sawVisibleTextAfterTool = true
          }
          stream.push({
            type: 'text_delta',
            contentIndex: openBlockIndex,
            delta,
            partial: message,
          })
        }
      }

      activeTurn = turn
      turn.boundaryEntryId = resolveBoundaryEntryId()
      uiBridge.beginRequest({
        requestId: turn.requestId,
        boundaryEntryId: turn.boundaryEntryId,
        startedAt,
      })
      stream.push({ type: 'start', partial: message })

      try {
        if (!agyActive) {
          throw new Error(
            'AGY mode is off: run /agy on or switch back to a Pi model.',
          )
        }
        const promptBlocks = extractLatestUserPromptBlocks(context.messages)
        if (!promptBlocks) {
          throw new Error('No user prompt found in conversation context.')
        }

        if (options.signal) {
          if (options.signal.aborted) {
            turn.cancelled = true
            controller.abort(options.signal.reason)
          } else {
            outerAbortHandler = () => {
              turn.cancelled = true
              updateTurnWorkingStatus(turn, 'Cancelling AGY…')
              if (activeSessionId && acpClient?.alive) {
                acpClient.cancel(activeSessionId)
              }
              controller.abort(options.signal?.reason)
            }
            options.signal.addEventListener('abort', outerAbortHandler, {
              once: true,
            })
          }
        }

        updateTurnWorkingStatus(turn, 'Starting AGY…')

        const listener: AcpSessionListener = {
          onUpdate: (update) => {
            if (
              update.sessionUpdate === 'config_option_update' &&
              Array.isArray(update.configOptions)
            ) {
              if (catalog.observe(update.configOptions) && agyActive) {
                registerAgyProvider()
              }
              return
            }

            const chunkText =
              update.content &&
              !Array.isArray(update.content) &&
              update.content.type === 'text' &&
              typeof update.content.text === 'string'
                ? update.content.text
                : ''

            if (
              update.sessionUpdate === 'agent_thought_chunk' &&
              chunkText.length > 0
            ) {
              updateTurnWorkingStatus(turn, 'Thinking…')
              syncUiPhase('thinking')
              appendStreamDelta('thinking', chunkText)
              return
            }

            if (
              update.sessionUpdate === 'agent_message_chunk' &&
              chunkText.length > 0
            ) {
              updateTurnWorkingStatus(turn, 'Writing reply…')
              syncUiPhase('writing')
              appendStreamDelta('text', chunkText)
              return
            }

            if (
              update.sessionUpdate === 'tool_call' ||
              update.sessionUpdate === 'tool_call_update'
            ) {
              const toolCallId =
                typeof update.toolCallId === 'string' && update.toolCallId.length > 0
                  ? update.toolCallId
                  : undefined
              if (!toolCallId) return
              const isNewTool = !turn.toolCalls.has(toolCallId)
              if (isNewTool) {
                // Freeze the open thinking/text block only when a new tool first arrives so
                // repeated tool_call or late tool_call_update events never split later text.
                closeOpenBlock()
                syncUiPhase('executing')
              }
              recordToolUpdate(turn, update, message.content.length - 1)
            }
          },
          onPermission: async (req) => {
            // Freeze the open thinking block before the interaction wait.
            closeOpenBlock()
            const toolName = req.toolCall?.name ?? 'tool'
            syncUiPhase('waiting_permission', toolName)
            const interactionId = pushTurnInteraction(
              turn,
              `Waiting for permission (${toolName})…`,
            )
            try {
              const ui = latestUiCtx?.hasUI ? latestUiCtx.ui : undefined
              return await promptPermission(ui, req, controller.signal)
            } finally {
              popTurnInteraction(turn, interactionId)
              restorePhaseAfterInteraction(turn)
            }
          },
          onElicitation: async (req) => {
            // Freeze the open thinking block before the questionnaire wait.
            closeOpenBlock()
            syncUiPhase('waiting_answer')
            const interactionId = pushTurnInteraction(
              turn,
              'Waiting for your answer…',
            )
            try {
              const toolCall = req.toolCallId
                ? turn.toolCalls.get(req.toolCallId)
                : undefined
              const rawArgs = req.toolCallId
                ? turn.rawToolArgs.get(req.toolCallId)
                : undefined
              const ui = latestUiCtx?.hasUI ? latestUiCtx.ui : undefined
              return await promptElicitation(ui, req, {
                toolCall,
                rawArgs,
                signal: controller.signal,
              })
            } finally {
              popTurnInteraction(turn, interactionId)
              restorePhaseAfterInteraction(turn)
            }
          },
        }

        const cwd = latestUiCtx?.cwd ?? process.cwd()
        const { client, sessionId } = await ensureClientAndSession(cwd, listener)
        const requestedThinking = options.reasoning ?? latestUiCtx?.thinkingLevel
        const synced = await syncConfigIfNeeded(
          client,
          sessionId,
          model.id,
          requestedThinking,
        )
        finalModel = synced.familyId
        updateTurnWorkingStatus(turn, 'Thinking…')

        const promptResult = await client.prompt(
          sessionId,
          promptBlocks,
          controller.signal,
        )
        closeOpenBlock()

        const u = promptResult.usage
        if (u) {
          const input = u.inputTokens ?? 0
          const output = (u.outputTokens ?? 0) + (u.thoughtTokens ?? 0)
          const cacheRead = u.cachedReadTokens ?? 0
          const cacheWrite = u.cachedWriteTokens ?? 0
          const totalTokens =
            u.totalTokens ?? input + output + cacheRead + cacheWrite
          message.usage = {
            input,
            output,
            cacheRead,
            cacheWrite,
            totalTokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          }
        }

        // Append before publishing `done` so Pi splices the tool summary before
        // the streaming assistant component (and persists it before the reply).
        finalizeTurn('completed')
        message.stopReason = 'stop'
        stream.push({ type: 'done', reason: 'stop', message })
      } catch (error) {
        closeOpenBlock()
        const aborted = turn.cancelled || Boolean(options.signal?.aborted)
        message.stopReason = aborted ? 'aborted' : 'error'
        if (!aborted) {
          message.errorMessage =
            error instanceof Error ? error.message : String(error)
        }
        finalizeTurn(
          aborted ? 'cancelled' : 'failed',
          aborted ? 'Operation aborted' : message.errorMessage || 'Error',
        )
        stream.push({
          type: 'error',
          reason: message.stopReason,
          error: message,
        })
      } finally {
        if (outerAbortHandler && options.signal) {
          options.signal.removeEventListener('abort', outerAbortHandler)
        }
        setWorkingStatus(undefined)
        if (activeTurn === turn) activeTurn = undefined
        stream.end()
      }
    })()

    return stream
  }

  // Render optional collapsible tool summary directly before assistant replies.
  pi.registerEntryRenderer<ToolsEntryData>(TOOLS_ENTRY, (entry, options, theme) =>
    renderToolsEntry(entry.data, options, theme),
  )

  const LOCK_ALLOWED_COMMANDS = new Set([
    '/agy',
    '/new',
    '/resume',
    '/help',
    '/visor',
    '/quit',
    '/exit',
    '/reload',
  ])

  const formatLockHint = (
    reason: LockReason,
  ): { status: string; notice: string } => {
    if (reason === 'pi-in-agy') {
      return {
        status: '● read-only · Pi session (AGY on)',
        notice:
          'Read-only lock: AGY mode is active, so sending messages or renaming this plain Pi session is disabled (history browsing allowed). Run /agy off to unlock this Pi session, or /new to start an AGY session.',
      }
    }
    return {
      status: '● read-only · AGY session (AGY off)',
      notice:
        'Read-only lock: Pi mode is active, so sending messages or renaming this AGY session is disabled (history browsing allowed). Run /agy on to unlock this AGY session, or /new to start a Pi session.',
    }
  }

  const renderReadOnlyStatus = (
    ctx: ExtensionContext | undefined,
    reason: LockReason | undefined,
  ): void => {
    if (sessionDisposed || !ctx?.hasUI) return
    try {
      if (!reason) {
        ctx.ui.setStatus(PROVIDER_ID, undefined)
        footerTui?.requestRender()
        return
      }
      const { status } = formatLockHint(reason)
      const styled =
        typeof ctx.ui.theme?.fg === 'function'
          ? ctx.ui.theme.fg('muted', status)
          : status
      ctx.ui.setStatus(PROVIDER_ID, styled)
      footerTui?.requestRender()
    } catch {
      // Ignore stale ExtensionContext.
    }
  }

  const enterReadOnlyLock = async (
    ctx: ExtensionContext,
    reason: LockReason,
  ): Promise<void> => {
    cancelActiveTurn()
    if (agyActive) {
      await disableAgyMode(ctx, {
        persistState: false,
        quiet: true,
        restoreModel: false,
      })
    } else {
      agyActive = false
      clearAgyFooter(ctx)
      pi.unregisterProvider(PROVIDER_ID)
    }
    lockReason = reason
    renderReadOnlyStatus(ctx, reason)
    if (ctx.hasUI) {
      ctx.ui.notify(formatLockHint(reason).notice, 'warning')
    }
  }

  const clearReadOnlyLock = (ctx?: ExtensionContext): void => {
    if (!lockReason) return
    lockReason = undefined
    if (!agyActive) {
      renderReadOnlyStatus(ctx, undefined)
    }
  }

  installUnifiedSessionListColors(() => latestUiCtx?.ui?.theme)

  pi.on('session_start', async (event, ctx) => {
    sessionDisposed = false
    latestUiCtx = ctx
    installUnifiedSessionListColors(() => latestUiCtx?.ui?.theme ?? ctx.ui?.theme)
    // A provider reload starts a new generation; ordinary session changes
    // retain the service generation but replace the branch scope.
    const restarted = uiBridge.restart(
      `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    )
    if (!restarted) uiBridge.refreshScope()
    try {
      await handleSessionStart(event, ctx)
    } finally {
      // The session context is ready: announce the API v2 service.
      emitUiReady()
    }
  })

  const handleSessionStart = async (
    event: { reason?: string },
    ctx: ExtensionContext,
  ): Promise<void> => {
    invalidateModelRefresh()

    const handoff = consumeModeHandoff(cacheDir)
    if (handoff) {
      desiredAgyMode = handoff.desiredMode === 'agy'
      if (handoff.mode) activeMode = handoff.mode
      if (handoff.modelId) lastAgyModelId = handoff.modelId
      if (handoff.effort) lastAgyEffort = handoff.effort
    } else if (event.reason === 'startup' || event.reason === 'new') {
      desiredAgyMode = false
    }

    if (event.reason === 'new') {
      lastBranchInspection = undefined
      desiredAcpSessionId = undefined
      persistedAcpSessionId = undefined
      clearReadOnlyLock(ctx)
      if (activeSessionId) {
        await resetAcpSession()
      }
      if (desiredAgyMode) {
        await enableAgyMode(ctx, {
          persistState: true,
          restored: false,
          waitForModelRefresh: false,
          preferredEffort: handoff?.effort ?? lastAgyEffort,
        })
        return
      }
      if (agyActive) {
        await disableAgyMode(ctx, { persistState: false, quiet: true })
      }
      return
    }

    const branch = ctx.sessionManager?.getBranch?.() ?? []
    const inspected = inspectBranchAgyState(branch)
    lastBranchInspection = inspected
    if (activeSessionId && activeSessionId !== inspected.acpSessionId) {
      await resetAcpSession()
    }

    if (desiredAgyMode) {
      if (inspected.sessionKind === 'pi') {
        desiredAcpSessionId = undefined
        persistedAcpSessionId = undefined
        await enterReadOnlyLock(ctx, 'pi-in-agy')
        return
      }
      clearReadOnlyLock(ctx)
      desiredAcpSessionId = inspected.acpSessionId
      persistedAcpSessionId = inspected.acpSessionId
      if (inspected.mode) activeMode = inspected.mode
      if (inspected.modelId) lastAgyModelId = inspected.modelId
      await enableAgyMode(ctx, {
        persistState: inspected.sessionKind === 'empty',
        restored: inspected.sessionKind === 'agy',
        waitForModelRefresh: false,
        preferredEffort: inspected.effort ?? handoff?.effort,
        fallbackFirstUserText: inspected.firstUserText,
      })
      return
    }

    if (inspected.sessionKind === 'agy') {
      desiredAcpSessionId = inspected.acpSessionId
      persistedAcpSessionId = inspected.acpSessionId
      await enterReadOnlyLock(ctx, 'agy-in-pi')
      return
    }

    clearReadOnlyLock(ctx)
    desiredAcpSessionId = undefined
    persistedAcpSessionId = undefined
    if (agyActive) {
      await disableAgyMode(ctx, {
        persistState: false,
        quiet: true,
        restoreModel: false,
      })
    }
  }

  pi.on('session_info_changed', (event, ctx) => {
    latestUiCtx = ctx
    if (!agyActive || lockReason || isUpdatingSessionName) return
    if (
      typeof event.name === 'string' &&
      event.name.trim().length > 0 &&
      !hasAgySessionPrefix(event.name)
    ) {
      applyAgySessionName(formatAgySessionName(event.name))
    }
  })

  pi.on('session_before_fork', (_event, ctx) => {
    latestUiCtx = ctx
    if (!lockReason) return undefined
    if (ctx.hasUI) {
      ctx.ui.notify(
        'Read-only lock: switch to the matching mode (/agy off or /agy on) before forking.',
        'warning',
      )
    }
    return { cancel: true }
  })

  pi.on('session_before_tree', (_event, ctx) => {
    latestUiCtx = ctx
    if (!lockReason) return undefined
    if (ctx.hasUI) {
      ctx.ui.notify(
        'Read-only lock: switch to the matching mode (/agy off or /agy on) before editing the session tree.',
        'warning',
      )
    }
    return { cancel: true }
  })

  pi.on('session_shutdown', async (event) => {
    const nextDesiredAgy =
      pendingModeSwitch !== undefined
        ? pendingModeSwitch === 'agy'
        : desiredAgyMode || agyActive
    pendingModeSwitch = undefined
    if (
      event.reason === 'new' ||
      event.reason === 'resume' ||
      event.reason === 'fork' ||
      event.reason === 'reload'
    ) {
      let currentEffort = lastAgyEffort
      if (agyActive) {
        try {
          currentEffort = asEffort(latestUiCtx?.thinkingLevel) ?? lastAgyEffort
        } catch {
          // Fallback to cached lastAgyEffort if ctx is already invalid.
        }
      }
      writeModeHandoff(cacheDir, {
        desiredMode: nextDesiredAgy ? 'agy' : 'pi',
        active: nextDesiredAgy,
        mode: activeMode,
        ...(lastAgyModelId ? { modelId: lastAgyModelId } : {}),
        ...(currentEffort ? { effort: currentEffort } : {}),
      })
    } else {
      clearModeHandoff(cacheDir)
    }

    sessionDisposed = true
    uiEpoch++
    footerTui = undefined
    latestUiCtx = undefined
    // Settle the running turn through the shared finalization guard so the
    // terminal record is appended exactly once. A shutdown that was not
    // triggered by a user cancellation is an interruption, not a cancellation.
    const shuttingDownTurn = activeTurn
    const wasUserCancelled = shuttingDownTurn?.cancelled === true
    cancelActiveTurn()
    shuttingDownTurn?.finalize?.(
      wasUserCancelled ? 'cancelled' : 'interrupted',
      wasUserCancelled ? 'Operation aborted' : 'Session ended',
    )
    if (activeTurn === shuttingDownTurn) activeTurn = undefined
    stopAcpClient()
    // A new provider instance starts with a new generation; the bridge is
    // disposed so stale consumers are closed with `provider_reload`.
    uiBridge.dispose()
  })

  pi.on('session_tree', (_event, ctx) => {
    latestUiCtx = ctx
    // Branch navigation changes the active scope: close old consumers with
    // `scope_changed` and announce the new scope.
    uiBridge.refreshScope()
    emitUiReady()
  })

  pi.on('session_compact', (_event, ctx) => {
    latestUiCtx = ctx
    // A rebuild changes the active scope as well.
    uiBridge.refreshScope()
    emitUiReady()
  })

  // Model refresh owns its lifecycle hooks, independently of UI presentation.
  pi.on('session_shutdown', invalidateModelRefresh)
  pi.on('session_tree', invalidateModelRefresh)
  pi.on('session_compact', invalidateModelRefresh)

  pi.on('session_before_compact', (event, ctx) => {
    latestUiCtx = ctx
    if (lockReason) return { cancel: true }
    if (!agyActive) return undefined
    if (event.reason === 'manual' && ctx.hasUI) {
      ctx.ui.notify(
        'AGY manages its own context window via acp; Pi compaction skipped.',
        'info',
      )
    }
    return { cancel: true }
  })

  pi.on('thinking_level_select', (event, ctx) => {
    latestUiCtx = ctx
    if (lockReason || isSyncingSelection || !agyActive) return
    if (ctx.model?.provider !== PROVIDER_ID) return
    const aligned = alignAgyThinkingLevel(ctx.model.id, event.level)
    if (aligned) {
      lastAgyEffort = aligned
    }
    persistSessionState(ctx, true)
    footerTui?.requestRender()
    void syncIdleAcpConfig(ctx)
  })

  pi.on('model_select', (event, ctx) => {
    latestUiCtx = ctx
    if (lockReason) return
    if (!agyActive) {
      clearQuotaStatus(ctx)
      return
    }
    if (event.model.provider === PROVIDER_ID) {
      lastAgyModelId = event.model.id
      if (isSyncingSelection) {
        lastAgyEffort = asEffort(ctx.thinkingLevel) ?? lastAgyEffort
        refreshQuotaInBackground(ctx)
        return
      }
      const aligned = alignAgyThinkingLevel(event.model.id, ctx.thinkingLevel)
      if (aligned) {
        lastAgyEffort = aligned
      }
      persistSessionState(ctx, true)
      footerTui?.requestRender()
      refreshQuotaInBackground(ctx)
      void syncIdleAcpConfig(ctx)
    } else {
      clearQuotaStatus(ctx)
      if (!isSyncingSelection && event.source !== 'restore' && ctx.hasUI) {
        ctx.ui.notify(
          `Switched to ${event.model.provider}/${event.model.id}; AGY mode is still on (/agy off to return to standard Pi).`,
          'info',
        )
      }
    }
  })

  pi.on('input', (event, ctx) => {
    latestUiCtx = ctx
    const trimmed = event.text.trimStart()

    if (lockReason) {
      const cmdToken = trimmed.startsWith('/')
        ? trimmed.split(/\s+/, 1)[0].toLowerCase()
        : undefined
      if (cmdToken && LOCK_ALLOWED_COMMANDS.has(cmdToken)) {
        return { action: 'continue' }
      }
      if (ctx.hasUI) {
        const msg =
          cmdToken === '/name' || cmdToken === '/fork' || cmdToken === '/compact'
            ? 'Read-only lock: renaming, forking, or compacting is disabled in a mismatched mode.'
            : formatLockHint(lockReason).notice
        ctx.ui.notify(msg, 'warning')
      }
      return { action: 'handled' }
    }

    if (event.source === 'extension') return { action: 'continue' }
    if (trimmed.startsWith('/')) return { action: 'continue' }

    if (!agyActive) {
      if (ctx.model?.provider === PROVIDER_ID) {
        if (ctx.hasUI) {
          ctx.ui.notify(
            'AGY mode is off: run /agy on or switch back to a Pi model.',
            'warning',
          )
        }
        return { action: 'handled' }
      }
      return { action: 'continue' }
    }

    if (ctx.model?.provider !== PROVIDER_ID) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          'AGY mode is active: non-agy models are disabled. Select an agy/* model or run /agy off.',
          'warning',
        )
      }
      return { action: 'handled' }
    }

    lastAgyModelId = ctx.model.id
    lastAgyEffort = asEffort(ctx.thinkingLevel) ?? lastAgyEffort
    ensureAgySessionName(ctx, event.text)
    const images = collectInputImages(
      event.text,
      event.images,
      ctx.cwd ?? process.cwd(),
    )
    if (images.length > (event.images?.length ?? 0)) {
      return {
        action: 'transform',
        text: event.text,
        images,
      }
    }
    return { action: 'continue' }
  })

  pi.on('before_agent_start', (_event, ctx) => {
    latestUiCtx = ctx
    if (agyActive) {
      if (ctx.model?.provider !== PROVIDER_ID && ctx.hasUI) {
        ctx.ui.notify(
          'AGY mode is active: non-agy models are disabled. Select an agy/* model or run /agy off.',
          'warning',
        )
      }
      return { systemPrompt: '' }
    }
    return undefined
  })

  pi.on('agent_end', (_event, ctx) => {
    latestUiCtx = ctx
    if (!agyActive) return
    refreshQuotaInBackground(ctx, {
      cooldownMs: deps.turnQuotaCooldownMs ?? TURN_QUOTA_COOLDOWN_MS,
    })
  })

  const enableAgyMode = async (
    ctx: ExtensionContext,
    options: {
      persistState?: boolean
      restored?: boolean
      waitForModelRefresh?: boolean
      preferredEffort?: Effort
      fallbackFirstUserText?: string
    } = {},
  ): Promise<void> => {
    latestUiCtx = ctx
    clearIdleStopTimer()
    if (ctx.model && ctx.model.provider !== PROVIDER_ID) {
      previousNonAgyModel = {
        provider: ctx.model.provider,
        id: ctx.model.id,
      }
      previousThinkingLevel = ctx.thinkingLevel
    }
    agyActive = true
    desiredAgyMode = true
    clearReadOnlyLock(ctx)
    registerAgyProvider()

    const isInitialAgyModel = !lastAgyModelId
    const preferredId =
      lastAgyModelId ??
      catalog.list().find((m) => m.id === DEFAULT_AGY_MODEL_ID)?.id ??
      catalog.list()[0]?.id ??
      DEFAULT_AGY_MODEL_ID
    const target =
      ctx.modelRegistry.find(PROVIDER_ID, preferredId) ??
      ctx.modelRegistry.getAll().find((m) => m.provider === PROVIDER_ID)
    if (target) {
      isSyncingSelection = true
      try {
        await pi.setModel(target)
        const desiredEffort =
          options.preferredEffort ??
          (isInitialAgyModel ? DEFAULT_EFFORT : undefined)
        const aligned = alignAgyThinkingLevel(
          target.id,
          desiredEffort ?? ctx.thinkingLevel,
          ctx.thinkingLevel,
        )
        lastAgyModelId = target.id
        if (aligned) {
          lastAgyEffort = aligned
        }
      } catch (error) {
        agyActive = false
        desiredAgyMode = false
        clearAgyFooter(ctx)
        pi.unregisterProvider(PROVIDER_ID)
        throw error
      } finally {
        isSyncingSelection = false
      }
    } else if (typeof pi.setThinkingLevel === 'function') {
      isSyncingSelection = true
      try {
        pi.setThinkingLevel(options.preferredEffort ?? DEFAULT_EFFORT)
      } finally {
        isSyncingSelection = false
      }
    }

    lastAgyEffort = asEffort(ctx.thinkingLevel) ?? options.preferredEffort ?? DEFAULT_EFFORT
    if (options.restored) {
      const branchFallback =
        options.fallbackFirstUserText ??
        inspectBranchAgyState(ctx.sessionManager?.getBranch?.() ?? []).firstUserText
      ensureAgySessionName(ctx, branchFallback)
    }
    if (options.persistState !== false) {
      persistSessionState(ctx, true)
    }

    installAgyFooter(ctx)
    refreshQuotaInBackground(ctx)

    // Warm up ACP & session (and pre-sync model/effort/mode) in the background.
    if ((!acpClient?.alive || !activeSessionId) && !activeTurn) {
      void warmUpClientAndConfig(ctx)
    } else if (!activeTurn) {
      void syncIdleAcpConfig(ctx)
    }

    const refreshed = refreshModelDirectory(ctx).then((current) => {
      if (!current || !ctx.hasUI) return
      const msg = options.restored
        ? `AGY mode restored (agy/${lastAgyModelId ?? preferredId} · ${ctx.thinkingLevel ?? DEFAULT_EFFORT}).`
        : `AGY mode enabled (agy/${lastAgyModelId ?? preferredId} · ${ctx.thinkingLevel ?? DEFAULT_EFFORT}). Use /agy model (or /model + Tab → all) to switch agy/* models.`
      ctx.ui.notify(msg, 'info')
    })
    // Host session_start must not delay the Visor ready handshake for a CLI query.
    if (options.waitForModelRefresh !== false) await refreshed
  }

  const disableAgyMode = async (
    ctx: ExtensionContext,
    options: { persistState?: boolean; quiet?: boolean; restoreModel?: boolean } = {},
  ): Promise<void> => {
    latestUiCtx = ctx
    invalidateModelRefresh()
    cancelActiveTurn()
    agyActive = false
    clearQuotaStatus(ctx)
    clearAgyFooter(ctx)
    pi.unregisterProvider(PROVIDER_ID)

    let restoreCandidate: ReturnType<typeof ctx.modelRegistry.find> | undefined
    if (options.restoreModel !== false) {
      const settings = getSettings()
      restoreCandidate =
        (previousNonAgyModel &&
          ctx.modelRegistry.find(
            previousNonAgyModel.provider,
            previousNonAgyModel.id,
          )) ||
        (settings?.defaultProvider &&
          settings?.defaultModel &&
          ctx.modelRegistry.find(settings.defaultProvider, settings.defaultModel)) ||
        ctx.modelRegistry.getAvailable().find((m) => m.provider !== PROVIDER_ID)

      isSyncingSelection = true
      try {
        if (restoreCandidate) {
          await pi.setModel(restoreCandidate)
        }
        if (previousThinkingLevel && typeof pi.setThinkingLevel === 'function') {
          pi.setThinkingLevel(previousThinkingLevel)
        }
      } finally {
        isSyncingSelection = false
      }
    }
    if (options.persistState !== false) {
      persistSessionState(ctx, false)
    }
    scheduleIdleStop()

    if (ctx.hasUI && !options.quiet) {
      const label = restoreCandidate
        ? `${restoreCandidate.provider}/${restoreCandidate.id}`
        : 'none'
      ctx.ui.notify(`AGY mode disabled. Active model: ${label}`, 'info')
    }
  }

  const startNewIsolatedSession = async (
    ctx: ExtensionContext,
    targetMode: 'agy' | 'pi',
  ): Promise<boolean> => {
    const newSessionFn = (
      ctx as ExtensionContext & {
        newSession?: () => Promise<{ cancelled?: boolean } | undefined>
      }
    ).newSession
    if (typeof newSessionFn !== 'function') return false
    pendingModeSwitch = targetMode
    try {
      const res = await newSessionFn.call(ctx)
      if (res?.cancelled) {
        pendingModeSwitch = undefined
        clearModeHandoff(cacheDir)
      }
    } catch (error) {
      pendingModeSwitch = undefined
      clearModeHandoff(cacheDir)
      throw error
    }
    return true
  }

  const switchToAgySession = async (
    ctx: ExtensionCommandContext,
    sessionPath: string,
  ): Promise<boolean> => {
    if (typeof ctx.switchSession !== 'function') return false
    pendingModeSwitch = 'agy'
    try {
      const res = await ctx.switchSession(sessionPath)
      if (res?.cancelled) {
        pendingModeSwitch = undefined
        clearModeHandoff(cacheDir)
        return false
      }
    } catch (error) {
      pendingModeSwitch = undefined
      clearModeHandoff(cacheDir)
      throw error
    }
    return true
  }

  const AGY_FILE_MARKERS = [
    PROVIDER_ID,
    SESSION_STATE_ENTRY,
    TOOLS_ENTRY,
    LEGACY_TURN_ENTRY,
    LEGACY_USER_ENTRY,
  ] as const

  const handleAgyResume = async (
    resumeTokens: readonly string[],
    ctx: ExtensionCommandContext,
  ): Promise<void> => {
    if (activeTurn) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          'An AGY turn is currently running. Run /agy stop before switching sessions.',
          'warning',
        )
      }
      return
    }

    const parsed = parseAgyResumeArgs(resumeTokens)
    const sessionDir = (
      ctx.sessionManager as { getSessionDir?: () => string | undefined } | undefined
    )?.getSessionDir?.()
    const allSessions = deps.listSessions
      ? await deps.listSessions(parsed.scope, ctx)
      : parsed.scope === 'all'
        ? await SessionManager.listAll()
        : await SessionManager.list(ctx.cwd, sessionDir)

    const candidates = filterAgySessions(
      allSessions,
      (info) =>
        isAgySessionFile(
          info.path,
          (entries) => inspectBranchAgyState(entries).sessionKind === 'agy',
          AGY_FILE_MARKERS,
        ),
      parsed.query,
    )

    if (candidates.length === 0) {
      if (ctx.hasUI) {
        const msg = parsed.query
          ? `No AGY sessions matched "${parsed.query}"${parsed.scope === 'cwd' ? ' in this folder (try /agy resume all).' : '.'}`
          : parsed.scope === 'cwd'
            ? 'No AGY sessions found in this folder. Try /agy resume all or /agy on to start one.'
            : 'No AGY sessions found.'
        ctx.ui.notify(msg, 'info')
      }
      return
    }

    const currentPath = (
      ctx.sessionManager as { getSessionFile?: () => string | undefined } | undefined
    )?.getSessionFile?.()

    let target: SessionInfo | undefined
    if (parsed.mode === 'last') {
      target =
        candidates[0]?.path === currentPath ? candidates[1] : candidates[0]
      if (!target) {
        if (ctx.hasUI) {
          ctx.ui.notify('Already in the only matching AGY session.', 'info')
        }
        return
      }
    } else if (parsed.mode === 'query' && candidates.length === 1) {
      target = candidates[0]
      if (target.path === currentPath) {
        if (ctx.hasUI) {
          ctx.ui.notify('Already in that AGY session.', 'info')
        }
        return
      }
    } else {
      if (!ctx.hasUI) {
        return
      }
      const choices = formatResumeChoiceLabels(candidates, {
        currentPath,
        showCwd: parsed.scope === 'all',
      })
      const picked = await ctx.ui.select(
        parsed.scope === 'all'
          ? 'Resume AGY session (all folders)'
          : 'Resume AGY session (current folder)',
        choices.map((c) => c.label),
      )
      if (!picked) return
      target = choices.find((c) => c.label === picked)?.session
      if (!target) return
      if (target.path === currentPath) {
        ctx.ui.notify('Already in that AGY session.', 'info')
        return
      }
    }

    if (typeof ctx.switchSession !== 'function') {
      if (ctx.hasUI) {
        ctx.ui.notify('Session switching is unavailable in this Pi host.', 'warning')
      }
      return
    }
    await switchToAgySession(ctx, target.path)
  }

  const completeAgyArguments = (prefix: string) => {
    const trimmedLeft = prefix.replace(/^\s+/, '')
    const endsWithSpace = /\s$/.test(trimmedLeft)
    const parts = trimmedLeft.length > 0 ? trimmedLeft.trim().split(/\s+/) : []

    if (parts.length === 0 || (parts.length === 1 && !endsWithSpace)) {
      const needle = (parts[0] ?? '').toLowerCase()
      return SUBCOMMANDS.filter((item) => item.value.startsWith(needle))
    }

    const sub = parts[0]?.toLowerCase()
    if (sub === 'mode' && (parts.length === 1 || (parts.length === 2 && !endsWithSpace))) {
      const needle = (parts[1] ?? '').toLowerCase()
      return AGY_MODES.filter((m) => m.startsWith(needle)).map((m) => ({
        value: `mode ${m}`,
        label: m,
        description: m === activeMode ? 'current' : undefined,
      }))
    }

    if (
      sub === 'permission' &&
      (parts.length === 1 || (parts.length === 2 && !endsWithSpace))
    ) {
      const needle = (parts[1] ?? '').toLowerCase()
      return TOOL_PERMISSIONS.filter((p) => p.startsWith(needle)).map((p) => ({
        value: `permission ${p}`,
        label: p,
      }))
    }

    if (
      sub === 'quota' &&
      (parts.length === 1 || (parts.length === 2 && !endsWithSpace))
    ) {
      const needle = (parts[1] ?? '').toLowerCase()
      const currentQuota = getQuotaDisplay()
      return QUOTA_DISPLAY_MODES.filter((q) => q.startsWith(needle)).map((q) => ({
        value: `quota ${q}`,
        label: q,
        description: q === currentQuota ? 'current' : undefined,
      }))
    }

    if (sub === 'model') {
      const models = agyActive ? (modelDirectory.snapshot ?? []) : []
      if (parts.length === 1 || (parts.length === 2 && !endsWithSpace)) {
        const needle = (parts[1] ?? '').toLowerCase()
        const matching = listAgyModelFamilies(models, acpModelTargets()).filter(
          (m) =>
            m.id.toLowerCase().includes(needle) ||
            m.name.toLowerCase().includes(needle),
        )
        matching.sort((a, b) => {
          const aPrefix = a.id.toLowerCase().startsWith(needle) ? 0 : 1
          const bPrefix = b.id.toLowerCase().startsWith(needle) ? 0 : 1
          return aPrefix - bPrefix
        })
        return matching.map((m) => ({
          value: `model ${m.id}`,
          label: m.name,
          description: m.id,
        }))
      }
      if ((parts.length === 2 && endsWithSpace) || (parts.length === 3 && !endsWithSpace)) {
        const targets = acpModelTargets()
        const effortNeedle = (parts[2] ?? '').toLowerCase()
        return matchAgyModels(models, targets, parts[1] ?? '').flatMap(({ id }) => {
          const target = targets.get(id)
          const effort = target?.effort
          return target && effort?.startsWith(effortNeedle) ? [{
            value: `model ${target.modelId} ${effort}`,
            label: effort,
            description: target.modelId,
          }] : []
        })
      }
    }

    if (sub === 'resume') {
      const items = completeResumeArguments(parts, endsWithSpace)
      return items.length > 0 ? items : null
    }

    return null
  }

  pi.registerCommand('agy', {
    description:
      'Control Antigravity Native backend (/agy on|off|model|mode|permission|quota|status|new|resume|stop|reset|help)',
    getArgumentCompletions: (prefix) => completeAgyArguments(prefix),
    handler: async (args, ctx) => {
      latestUiCtx = ctx
      const tokens = args.trim().split(/\s+/).filter(Boolean)
      const sub = (tokens[0] ?? 'status').toLowerCase()
      const arg = tokens[1]
      const arg2 = tokens[2]

      if (sub === 'help' || sub === '?') {
        if (ctx.hasUI) ctx.ui.notify(formatAgyHelp(), 'info')
        return
      }

      if (sub === 'on') {
        if (lockReason === 'agy-in-pi') {
          desiredAgyMode = true
          const inspected = lastBranchInspection
          if (inspected?.mode) activeMode = inspected.mode
          if (inspected?.modelId) lastAgyModelId = inspected.modelId
          await enableAgyMode(ctx, {
            persistState: false,
            restored: true,
            preferredEffort: inspected?.effort,
            fallbackFirstUserText: inspected?.firstUserText,
          })
          return
        }
        if (lockReason === 'pi-in-agy') {
          if (ctx.hasUI) {
            ctx.ui.notify(formatLockHint('pi-in-agy').notice, 'warning')
          }
          return
        }
        if (agyActive) {
          if (ctx.hasUI) {
            ctx.ui.notify(
              `AGY mode is already active (agy/${lastAgyModelId ?? DEFAULT_AGY_MODEL_ID} · ${ctx.thinkingLevel ?? DEFAULT_EFFORT}).`,
              'info',
            )
          }
          await refreshModelDirectory(ctx)
          return
        }
        if (await startNewIsolatedSession(ctx, 'agy')) {
          await pendingModelRefresh
          return
        }
        desiredAgyMode = true
        await enableAgyMode(ctx)
        return
      }

      if (sub === 'off') {
        invalidateModelRefresh()
        desiredAgyMode = false
        if (lockReason === 'pi-in-agy') {
          clearReadOnlyLock(ctx)
          if (ctx.hasUI) {
            ctx.ui.notify(
              'Switched to Pi mode; this Pi session is now unlocked.',
              'info',
            )
          }
          return
        }
        if (lockReason === 'agy-in-pi') {
          if (ctx.hasUI) {
            ctx.ui.notify(
              'Already in Pi mode; this AGY session remains read-only. Run /new to start a Pi session, or /agy on to unlock this AGY session.',
              'warning',
            )
          }
          return
        }
        if (!agyActive) {
          if (ctx.hasUI) {
            ctx.ui.notify('AGY mode is already off.', 'info')
          }
          return
        }
        if (await startNewIsolatedSession(ctx, 'pi')) {
          return
        }
        await disableAgyMode(ctx)
        return
      }

      if (sub === 'model') {
        if (!agyActive) {
          if (ctx.hasUI) {
            ctx.ui.notify('AGY mode is off. Run /agy on first.', 'warning')
          }
          return
        }
        const warn = (text: string) => { if (ctx.hasUI) ctx.ui.notify(text, 'warning') }
        const epoch = modelRefreshEpoch
        const isCurrent = () => epoch === modelRefreshEpoch && !sessionDisposed && agyActive
        await pendingModelRefresh
        if (!isCurrent()) return
        const rows = modelDirectory.snapshot
        if (!rows?.length) {
          warn(rows ? 'No AGY models are available.' : 'No verified AGY model list. Run /agy on to refresh it.')
          return
        }
        if (activeTurn) {
          warn('Wait for the current AGY turn before switching models.')
          return
        }

        let id: string | undefined = arg
        if (!arg) {
          if (!ctx.hasUI) return
          try { await connectPromise } catch { /* unavailable ACP directory */ }
          if (!isCurrent()) return
          const families = listAgyModelFamilies(modelDirectory.snapshot ?? [], acpModelTargets())
          if (!families.length) {
            warn('No model families have been confirmed by the active ACP session.')
            return
          }
          const current = families.find(({ id }) => ctx.model?.provider === PROVIDER_ID && id === ctx.model.id)
          id = await pickAgyModel(ctx.ui, current ? `Select AGY model (current: ${current.name})` : 'Select AGY model', families)
          if (!id) return
        }
        if (!isCurrent()) return
        const effort = asEffort(arg2?.toLowerCase())
        if (arg2 !== undefined && effort === undefined) {
          warn(`Unknown AGY effort "${arg2}".`)
          return
        }

        const apply = configSyncChain.catch(() => {}).then(async () => {
          if (!isCurrent() || activeTurn) return
          if ((!acpClient?.alive || !activeSessionId) && connectPromise) {
            // Join an existing warm-up without replacing its session listener.
            try { await connectPromise } catch { /* handled by the connection check below */ }
          }
          if (!isCurrent() || activeTurn) return
          const client = acpClient
          const sessionId = activeSessionId
          if (!client?.alive || !sessionId) {
            warn('AGY is not connected. Start an AGY turn or reconnect before switching models.')
            return
          }
          const currentRows = modelDirectory.snapshot ?? []
          const query = id ?? ''
          const isRequestedId = (row: { id: string }) => row.id.toLowerCase() === query.toLowerCase()
          if (rows.some(isRequestedId) && !currentRows.some(isRequestedId)) {
            warn('That model is no longer in the AGY model list.')
            return
          }
          const targets = acpModelTargets()
          // Retain short aliases (e.g. "argon"), but do not fuzzy-match removed full IDs.
          let matches = matchAgyModels(currentRows, targets, query, /^[a-z0-9]+$/i.test(query))
          if (effort) matches = matches.filter((row) => targets.get(row.id)?.effort === effort)
          if (!effort && matches.length > 1) {
            const family = targets.get(matches[0].id)?.modelId
            if (family && matches.every((row) => targets.get(row.id)?.modelId === family)) {
              matches = [matches[0]]
            }
          }
          if (matches.length !== 1) {
            warn(matches.length ? `Ambiguous AGY model. Use one of: ${matches.map((row) => row.id).join(', ')}` : 'No AGY model matches that ID and effort.')
            return
          }
          const listing = matches[0]
          const target = targets.get(listing.id)
          const chosenModel = target && ctx.modelRegistry.find(PROVIDER_ID, target.modelId)
          if (!target || !chosenModel) {
            warn('The active ACP session has not advertised a switch target for this model.')
            return
          }
          const isSameSession = () => isCurrent() && client.alive && client === acpClient && sessionId === activeSessionId
          try {
            const options = await client.setConfigOption(sessionId, 'model', target.modelId)
            if (!isSameSession()) return
            syncedModelId = undefined
            syncedEffort = undefined
            if (!options?.some((option) => (option.id === 'model' || option.category === 'model') && option.currentValue === target.modelId)) {
              throw new Error('ACP did not confirm the selected model')
            }
            syncedModelId = target.modelId
            if (effort) {
              const supported = options.some((option) => (option.id === 'thought_level' || option.category === 'thought_level') &&
                option.options?.some(({ value }) => value === effort))
              if (!supported) throw new Error('ACP did not offer the selected effort')
              const confirmed = await client.setConfigOption(sessionId, 'thought_level', effort)
              if (!isSameSession()) return
              if (!confirmed?.some((option) => (option.id === 'thought_level' || option.category === 'thought_level') && option.currentValue === effort)) {
                throw new Error('ACP did not confirm the selected effort')
              }
              syncedEffort = effort
            }
            isSyncingSelection = true
            try {
              if ((await pi.setModel(chosenModel)) === false) throw new Error('Pi did not accept the selected model')
              if (!isSameSession()) return
              lastAgyModelId = chosenModel.id
              if (effort) {
                pi.setThinkingLevel(effort)
                lastAgyEffort = effort
              }
            } finally {
              isSyncingSelection = false
            }
            persistSessionState(ctx, true)
            footerTui?.requestRender()
            refreshQuotaInBackground(ctx)
            if (ctx.hasUI) ctx.ui.notify(`AGY model switched to ${target.modelName ?? chosenModel.name}.`, 'info')
          } catch {
            if (!isSameSession()) return
            // Restore the Pi-selected model through the ordinary serialized sync path.
            syncedModelId = undefined
            syncedEffort = undefined
            void syncIdleAcpConfig(ctx)
            warn('Could not switch AGY model: ACP or Pi did not confirm the selection.')
          }
        })
        configSyncChain = apply.catch(() => {})
        await apply
        return
      }

      if (sub === 'new') {
        if (lockReason || !agyActive) {
          if (ctx.hasUI) {
            ctx.ui.notify(
              lockReason
                ? formatLockHint(lockReason).notice
                : 'AGY mode is off. Run /agy on first.',
              'warning',
            )
          }
          return
        }
        await resetAcpSession()
        persistedAcpSessionId = undefined
        persistSessionState(ctx, true, { acpSessionIdOverride: '' })
        if (ctx.hasUI) {
          ctx.ui.notify(
            'AGY ACP session cleared. Next prompt starts a fresh conversation.',
            'info',
          )
        }
        return
      }

      if (sub === 'resume') {
        await handleAgyResume(tokens.slice(1), ctx)
        return
      }

      if (sub === 'stop') {
        const stopped = cancelActiveTurn()
        if (ctx.hasUI) {
          ctx.ui.notify(
            stopped
              ? 'Requested cancellation of the running AGY turn.'
              : 'No AGY turn is currently running.',
            stopped ? 'info' : 'warning',
          )
        }
        return
      }

      if (sub === 'reset') {
        cancelActiveTurn()
        stopAcpClient()
        if (ctx.hasUI) {
          ctx.ui.notify('Restarted AGY ACP client state.', 'info')
        }
        if (agyActive && !activeTurn) {
          void warmUpClientAndConfig(ctx)
        }
        return
      }

      if (sub === 'mode') {
        let nextMode = asAgyMode(arg)
        if (!nextMode && arg === undefined && ctx.hasUI) {
          const picked = await ctx.ui.select(
            `AGY execution mode (current: ${activeMode})`,
            [...AGY_MODES],
          )
          nextMode = asAgyMode(picked)
          if (!nextMode) return
        }
        if (!nextMode) {
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Unknown mode "${arg ?? ''}". Use: ${AGY_MODES.join(' | ')}`,
              'warning',
            )
          }
          return
        }
        activeMode = nextMode
        if (agyActive) persistSessionState(ctx, true)
        footerTui?.requestRender()
        if (activeSessionId && acpClient?.alive) {
          const modeClient = acpClient
          const modeSessionId = activeSessionId
          const modeTarget = activeMode
          const modeTask = configSyncChain.catch(() => {}).then(async () => {
            if (!modeClient.alive || activeSessionId !== modeSessionId) return
            if (syncedMode !== modeTarget) {
              await modeClient.setConfigOption(modeSessionId, 'mode', modeTarget)
              syncedMode = modeTarget
            }
          })
          configSyncChain = modeTask.catch(() => {})
          await modeTask
        }
        if (ctx.hasUI) {
          ctx.ui.notify(`AGY mode set to: ${activeMode}`, 'info')
        }
        return
      }

      if (sub === 'permission') {
        let nextPerm = asToolPermission(arg)
        if (!nextPerm && arg === undefined) {
          const current = readAgyToolPermission(deps.userHome)
          if (ctx.hasUI) {
            const picked = await ctx.ui.select(
              `AGY CLI toolPermission (current: ${current ?? 'unset'})`,
              [...TOOL_PERMISSIONS],
            )
            nextPerm = asToolPermission(picked)
            if (!nextPerm) return
          } else {
            return
          }
        }
        if (!nextPerm) {
          if (ctx.hasUI) {
            ctx.ui.notify(
              `Unknown toolPermission "${arg ?? ''}". Use: ${TOOL_PERMISSIONS.join(' | ')}`,
              'warning',
            )
          }
          return
        }
        const ok = writeAgyToolPermission(nextPerm, deps.userHome)
        let restarted = false
        if (ok && !activeTurn) {
          if (acpClient) {
            stopAcpClient()
            restarted = true
          }
          if (agyActive) {
            void warmUpClientAndConfig(ctx)
          }
        }
        if (ctx.hasUI) {
          ctx.ui.notify(
            !ok
              ? 'Failed to update ~/.gemini/antigravity-cli/settings.json.'
              : restarted
                ? `Updated toolPermission to "${nextPerm}" and restarted idle agy process.`
                : activeTurn
                  ? `Updated toolPermission to "${nextPerm}". Run /agy reset after the current turn completes.`
                  : `Updated toolPermission to "${nextPerm}".`,
            ok ? 'info' : 'error',
          )
        }
        return
      }

      if (sub === 'quota') {
        if (arg) {
          const nextDisplay = asQuotaDisplay(arg)
          if (!nextDisplay) {
            if (ctx.hasUI) {
              ctx.ui.notify(
                `Unknown quota display "${arg}". Use: used | remaining`,
                'warning',
              )
            }
            return
          }
          quotaDisplay = nextDisplay
          writeQuotaDisplayPreference(nextDisplay, cacheDir)
        }
        const snapshot = await quotaReader.read(true)
        renderQuotaStatus(ctx, snapshot, ctx.model)
        const formatted = formatQuota(snapshot, Date.now(), getQuotaDisplay())
        if (ctx.hasUI) ctx.ui.notify(formatted.text, formatted.level)
        return
      }

      if (sub === 'status') {
        resolvedVersion ??= acpClient?.agentVersion
        if (!resolvedVersion) {
          try {
            const binary = getBinary()
            resolvedVersion = deps.readVersion
              ? await deps.readVersion(binary)
              : await readAgyVersion(binary, runCmd)
          } catch {
            // Keep version undefined if binary probe fails.
          }
        }
        const currentPerm = readAgyToolPermission(deps.userHome)
        const activeModelId =
          ctx.model?.provider === PROVIDER_ID ? ctx.model.id : lastAgyModelId
        const efforts = activeModelId
          ? catalog.effortsFor(activeModelId)
          : undefined
        const formatted = formatNativeStatus({
          active: agyActive,
          connected: Boolean(acpClient?.alive),
          busy: activeTurn !== undefined,
          binary: resolvedBinary,
          version: resolvedVersion,
          modelId: activeModelId,
          effort: catalog.resolveTarget(
            activeModelId ?? DEFAULT_AGY_MODEL_ID,
            ctx.thinkingLevel,
            DEFAULT_EFFORT,
          ).effort ?? DEFAULT_EFFORT,
          ...(efforts ? { efforts } : {}),
          mode: activeMode,
          toolPermission: currentPerm,
          sessionId: activeSessionId,
          tierName: catalog.tier()?.name,
          models: catalog.list(),
        })
        if (ctx.hasUI) ctx.ui.notify(formatted.text, formatted.level)
        return
      }

      if (ctx.hasUI) {
        ctx.ui.notify(
          `Unknown /agy subcommand "${sub}". Use: ${SUBCOMMANDS.map((s) => s.value).join(' | ')}`,
          'warning',
        )
      }
    },
  })
}
