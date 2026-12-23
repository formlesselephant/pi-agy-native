/**
 * Custom transcript entry renderer (`pi-agy-native-tools`) and AGY footer component.
 * @module pi-agy-native/render
 */

import { normalizeRequestSnapshot } from './ui-bridge.ts'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type {
  EntryRenderOptions,
  ExtensionContext,
  Theme,
} from '@earendil-works/pi-coding-agent'
import {
  Container,
  Spacer,
  Text,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
} from '@earendil-works/pi-tui'
import type {
  AgyMode,
  RequestSnapshot,
  ToolCallRecord,
  ToolsEntryData,
  ToolStatus,
} from './types.ts'

export const TOOLS_ENTRY = 'pi-agy-native-tools'

/** Canonical status wording shared with the unified UI specification. */
const STATUS_TEXT: Record<string, string> = {
  pending: 'Pending',
  in_progress: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
}

const REQUEST_STATUS_TEXT: Record<string, string> = {
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
}

/** Canonical waiting wording (API v2 phases). */
const PHASE_TEXT: Record<string, string> = {
  connecting: 'Working',
  thinking: 'Working',
  executing: 'Working',
  writing: 'Working',
  waiting_permission: 'Waiting for permission',
  waiting_answer: 'Waiting for answer',
  cancelling: 'Working',
  idle: 'Completed',
}

/**
 * Colour role of the request status dot.
 * `cancelled` is a warning, `interrupted` an error, everything else follows
 * the outcome semantics.
 */
function requestStatusColor(outcome: string): 'success' | 'error' | 'warning' {
  if (outcome === 'cancelled') return 'warning'
  if (outcome === 'failed' || outcome === 'interrupted') return 'error'
  return 'success'
}

function statusBadge(status: ToolCallRecord['status'] | ToolStatus, theme: Theme): string {
  switch (status) {
    case 'completed':
      return theme.fg('success', '●')
    case 'failed':
      return theme.fg('error', '●')
    case 'cancelled':
      return theme.fg('warning', '●')
    case 'interrupted':
      return theme.fg('error', '●')
    case 'pending':
      return theme.fg('warning', '○')
    default:
      return theme.fg('accent', '●')
  }
}

/** Format a duration using the shared compact notation (8s, 1m 12s). */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const totalSeconds = Math.floor(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
}

function isReadTool(tool: ToolCallRecord): boolean {
  return tool.kind === 'read' || /^read(?:_file)?$/i.test(tool.name)
}

/** Format a single-line working indicator for Pi's native spinner row. */
export function formatWorkingToolMessage(
  tool: ToolCallRecord,
  counts?: { done: number; total: number },
): string {
  const progress =
    counts && (counts.total > 1 || counts.done > 0)
      ? `(${counts.done}/${counts.total}) `
      : ''
  let body: string
  if (tool.name && tool.name !== 'tool') {
    const detail = tool.argsSummary ?? (tool.title !== tool.name ? tool.title : '')
    body = detail ? `${tool.name}: ${detail}` : tool.name
  } else if (tool.title && tool.title !== 'tool') {
    body = tool.title
  } else {
    body = tool.argsSummary ?? 'tool'
  }
  const suffix = tool.status === 'failed' ? ' · failed' : ''
  const raw = `${progress}${body}${suffix}`
  return raw.length > 96 ? `${raw.slice(0, 95)}…` : raw
}

function formatToolHeader(tool: ToolCallRecord, theme: Theme): string {
  const icon = statusBadge(tool.status, theme)
  const label = theme.bold(tool.name || 'tool')
  const titlePart =
    tool.title && tool.title !== tool.name
      ? ` ${theme.fg('dim', '·')} ${tool.title}`
      : ''
  const exitPart =
    typeof tool.exitCode === 'number'
      ? ` ${theme.fg(tool.exitCode === 0 ? 'dim' : 'error', `(exit ${tool.exitCode})`)}`
      : ''
  return `${icon} ${label}${titlePart}${exitPart}`
}

function appendToolDetailLines(
  lines: string[],
  tool: ToolCallRecord,
  theme: Theme,
  maxOutputLines: number,
  outputTruncated?: boolean,
): void {
  if (tool.argsSummary) {
    lines.push(theme.fg('dim', `  args: ${tool.argsSummary}`))
  }
  if (tool.locations && tool.locations.length > 0) {
    lines.push(theme.fg('dim', `  files: ${tool.locations.join(', ')}`))
  }
  if (tool.outputText && !isReadTool(tool)) {
    const rawLines = tool.outputText.replace(/\r/g, '').trimEnd().split('\n')
    const truncated = rawLines.length > maxOutputLines
    const visible = truncated ? rawLines.slice(-maxOutputLines) : rawLines
    if (truncated) {
      lines.push(
        theme.fg('dim', `  … ${rawLines.length - maxOutputLines} earlier lines`),
      )
    }
    for (const line of visible) {
      lines.push(theme.fg('toolOutput', `  ${line}`))
    }
  }
  if (outputTruncated) {
    lines.push(theme.fg('dim', '  output truncated'))
  }
}

function resolveToolSummaryName(tool: ToolCallRecord): string {
  const rawName = tool.name?.trim()
  if (rawName && rawName !== 'tool') return rawName
  const titleHead = tool.title
    ?.trim()
    .split(/[\s:(]+/, 1)[0]
    ?.trim()
  if (titleHead) return titleHead
  const kind = tool.kind?.trim()
  return kind || 'tool'
}

export function formatToolSummaryList(
  toolCalls: readonly ToolCallRecord[],
  maxDistinct = 4,
): string {
  const counts = new Map<string, number>()
  for (const tool of toolCalls) {
    const label = resolveToolSummaryName(tool)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const entries = [...counts.entries()]
  const visible = entries
    .slice(0, maxDistinct)
    .map(([name, count]) => (count > 1 ? `${name}×${count}` : name))
  if (entries.length > maxDistinct) {
    visible.push(`+${entries.length - maxDistinct} more`)
  }
  return visible.join(', ')
}

/**
 * Convert a canonical API v2 request snapshot into the legacy tool record
 * shape used by the base renderer. v2 keeps precise terminal states.
 */
function toolRecordsFromRequest(
  request: RequestSnapshot,
): ToolCallRecord[] {
  return request.tools.map((tool) => ({
    id: tool.toolCallId,
    name: tool.toolName,
    title: tool.toolName,
    status: tool.status,
    argsSummary: tool.argsSummary,
    rawArgs: tool.args as Record<string, unknown>,
    outputText: tool.outputText,
    exitCode: tool.exitCode,
    durationMs: tool.durationMs,
    isError: tool.status === 'failed' || tool.status === 'interrupted',
  }))
}

/** Validate the legacy fields read by the renderer before using persisted data. */
function isRenderableLegacyTool(value: unknown): value is ToolCallRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const tool = value as Record<string, unknown>
  if (typeof tool.id !== 'string' || typeof tool.name !== 'string') return false
  if (typeof tool.title !== 'string' || typeof tool.status !== 'string') return false
  for (const key of ['argsSummary', 'kind', 'outputText']) {
    if (tool[key] !== undefined && typeof tool[key] !== 'string') return false
  }
  if (tool.locations !== undefined && (
    !Array.isArray(tool.locations) ||
    !tool.locations.every((location) => typeof location === 'string')
  )) return false
  return true
}

/**
 * Render persisted `pi-agy-native-tools` entry before an AGY reply.
 * Prefers the API v2 `ui.request` snapshot when present and falls back to the
 * legacy `toolCalls` array for records without a valid v2 snapshot.
 */
export function renderToolsEntry(
  data: ToolsEntryData | undefined,
  options: EntryRenderOptions,
  theme: Theme,
): Component | undefined {
  if (!data) return undefined

  // History is untrusted JSON even though the entry has a static TS type.
  // Only a validated request may supply tools or request-level metadata.
  // A valid empty tools array remains authoritative (no legacy resurrection).
  const uiRequest = data.ui?.apiVersion === 2
    ? normalizeRequestSnapshot(data.ui.request)
    : undefined
  const toolCalls = uiRequest
    ? toolRecordsFromRequest(uiRequest)
    : Array.isArray(data.toolCalls)
      ? data.toolCalls.filter(isRenderableLegacyTool)
      : []
  if (toolCalls.length === 0) {
    return undefined
  }

  const total = toolCalls.length
  const failed = toolCalls.filter(
    (t) => t.status === 'failed' || t.status === 'interrupted',
  ).length
  const noun = total === 1 ? 'tool' : 'tools'
  // The request outcome owns the status dot when it is known.
  const statusIcon = uiRequest
    ? theme.fg(requestStatusColor(uiRequest.outcome), '●')
    : failed > 0
      ? theme.fg('error', '●')
      : theme.fg('success', '●')
  const toolNames = formatToolSummaryList(toolCalls)
  const namesPart = toolNames ? ` (${toolNames})` : ''
  const failedPart = failed > 0 ? ` · ${failed} failed` : ''
  const durationPart =
    typeof data.durationMs === 'number' && data.durationMs > 0
      ? ` · ${formatDuration(data.durationMs)}`
      : ''
  const requestStatus = uiRequest
    ? REQUEST_STATUS_TEXT[uiRequest.outcome]
    : undefined
  const statusPart = requestStatus ? ` · ${requestStatus}` : ''
  const waitingPhase =
    uiRequest?.phase === 'waiting_answer' ||
    uiRequest?.phase === 'waiting_permission'
  const phaseDetail = uiRequest && waitingPhase
    ? ` · ${PHASE_TEXT[uiRequest.phase]}${uiRequest.phaseDetail ? ` (${uiRequest.phaseDetail})` : ''}`
    : uiRequest?.phaseDetail
      ? ` · ${PHASE_TEXT[uiRequest.phase] ?? uiRequest.phase} (${uiRequest.phaseDetail})`
      : ''

  if (!options.expanded) {
    return new Text(
      `${statusIcon} ${theme.fg('dim', `${total} ${noun}${namesPart}${failedPart}${durationPart}${statusPart}${phaseDetail} (Ctrl+O to expand)`)}`,
      1,
      0,
    )
  }

  const container = new Container()
  container.addChild(
    new Text(
      `${statusIcon} ${theme.fg('dim', `${total} ${noun}${failedPart}${durationPart}${statusPart}${phaseDetail} · ${data.mode}`)}`,
      1,
      0,
    ),
  )
  const distinctSegments = uiRequest
    ? new Set(uiRequest.tools.map((t) => t.segment))
    : undefined
  const showSegments = Boolean(distinctSegments && distinctSegments.size > 1)
  let currentSegment: number | undefined
  for (const [index, tool] of toolCalls.entries()) {
    const seg = uiRequest?.tools[index]?.segment
    if (showSegments && seg !== undefined && seg !== currentSegment) {
      currentSegment = seg
      container.addChild(new Spacer(1))
      container.addChild(new Text(theme.fg('dim', `── segment ${seg + 1} ──`), 1, 0))
    } else {
      container.addChild(new Spacer(1))
    }
    const lines = [formatToolHeader(tool, theme)]
    const truncated = uiRequest?.tools[index]?.outputTruncated
    appendToolDetailLines(lines, tool, theme, 40, truncated)
    container.addChild(new Text(lines.join('\n'), 1, 0))
  }
  return container
}

/** Extract printable output text and exit code from an ACP tool update. */
export function extractToolUpdateOutput(update: {
  rawOutput?: unknown
  content?: unknown
}): { outputText?: string; exitCode?: number } {
  const rawOutput =
    update.rawOutput !== null &&
    typeof update.rawOutput === 'object' &&
    !Array.isArray(update.rawOutput)
      ? (update.rawOutput as Record<string, unknown>)
      : undefined
  const exitCode =
    typeof rawOutput?.exit_code === 'number'
      ? rawOutput.exit_code
      : typeof rawOutput?.exitCode === 'number'
        ? rawOutput.exitCode
        : undefined
  if (typeof rawOutput?.output === 'string' && rawOutput.output.length > 0) {
    return { outputText: rawOutput.output, exitCode }
  }
  if (Array.isArray(update.content)) {
    const parts: string[] = []
    for (const block of update.content) {
      if (block === null || typeof block !== 'object') continue
      const inner = (block as { content?: { type?: string; text?: string } })
        .content
      if (inner?.type === 'text' && typeof inner.text === 'string') {
        parts.push(inner.text)
      }
    }
    if (parts.length > 0) return { outputText: parts.join('\n'), exitCode }
  }
  return exitCode !== undefined ? { exitCode } : {}
}

export interface FooterDataSubset {
  getGitBranch(): string | null
  getExtensionStatuses(): ReadonlyMap<string, string>
  getAvailableProviderCount(): number
  onBranchChange(callback: () => void): () => void
}

function formatFooterTokens(count: number): string {
  if (count < 1000) return String(count)
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  return `${Math.round(count / 1_000_000)}M`
}

function formatFooterCwd(cwd: string, home = homedir()): string {
  if (!home) return cwd
  const resolvedCwd = resolve(cwd)
  const resolvedHome = resolve(home)
  const rel = relative(resolvedHome, resolvedCwd)
  const insideHome =
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  if (!insideHome) return cwd
  return rel === '' ? '~' : `~${sep}${rel}`
}

function sanitizeSingleLine(text: string): string {
  return text
    .replace(/[\r\n\t]/g, ' ')
    .replace(/ +/g, ' ')
    .trim()
}

const AGY_SESSION_PREFIX = '[agy]'
const LOW_QUOTA_WARNING_THRESHOLD = 20
const LOW_QUOTA_ERROR_THRESHOLD = 5

function styleFooterSessionName(cleanName: string, theme: Theme): string {
  if (!cleanName.startsWith(AGY_SESSION_PREFIX)) {
    return theme.fg('dim', cleanName)
  }
  const rest = cleanName.slice(AGY_SESSION_PREFIX.length)
  return rest
    ? `${theme.fg('syntaxVariable', AGY_SESSION_PREFIX)}${theme.fg('dim', rest)}`
    : theme.fg('syntaxVariable', AGY_SESSION_PREFIX)
}

function styleAgyQuotaStatus(rawStatus: string, theme: Theme): string {
  const clean = sanitizeSingleLine(rawStatus)
  if (!clean) return ''
  let out = ''
  let dimBuffer = ''
  let lastIndex = 0
  const percentPattern = /\b(\d{1,3})%/g
  for (const match of clean.matchAll(percentPattern)) {
    const start = match.index ?? 0
    const token = match[0]
    const pct = Number.parseInt(match[1], 10)
    const color =
      pct < LOW_QUOTA_ERROR_THRESHOLD
        ? 'error'
        : pct < LOW_QUOTA_WARNING_THRESHOLD
          ? 'warning'
          : undefined
    dimBuffer += clean.slice(lastIndex, start)
    if (color) {
      if (dimBuffer) {
        out += theme.fg('dim', dimBuffer)
        dimBuffer = ''
      }
      out += theme.fg(color, token)
    } else {
      dimBuffer += token
    }
    lastIndex = start + token.length
  }
  dimBuffer += clean.slice(lastIndex)
  if (dimBuffer) out += theme.fg('dim', dimBuffer)
  return out
}

function styleAgyModeBadge(mode: AgyMode, theme: Theme): string {
  switch (mode) {
    case 'auto':
      return theme.fg('syntaxVariable', 'auto')
    case 'accept-edits':
      return theme.fg('success', 'accept-edits')
    case 'plan':
      return theme.fg('mdLink', 'plan')
    default:
      return theme.fg('dim', 'default')
  }
}

function alignLeftRight(left: string, right: string, width: number): string {
  const cleanWidth = Math.max(1, width)
  let safeLeft = left
  let leftW = visibleWidth(safeLeft)
  if (leftW > cleanWidth) {
    safeLeft = truncateToWidth(safeLeft, cleanWidth, '...')
    leftW = visibleWidth(safeLeft)
  }
  const rightW = visibleWidth(right)
  const minGap = leftW > 0 && rightW > 0 ? 2 : 0
  if (leftW + minGap + rightW <= cleanWidth) {
    const gap = Math.max(0, cleanWidth - leftW - rightW)
    return `${safeLeft}${' '.repeat(gap)}${right}`
  }
  const availRight = cleanWidth - leftW - minGap
  if (availRight > 0) {
    const truncRight = truncateToWidth(right, availRight, '')
    const gap = Math.max(0, cleanWidth - leftW - visibleWidth(truncRight))
    return `${safeLeft}${' '.repeat(gap)}${truncRight}`
  }
  return safeLeft
}

/**
 * Custom footer active during `/agy on` that preserves Pi's cwd/context/model rows
 * and places AGY's execution mode flush bottom-right across from `AGY 5h · 7d`.
 */
export class AgyFooterComponent implements Component {
  private readonly tui: TUI
  private readonly theme: Theme
  private readonly footerData: FooterDataSubset
  private readonly ctx: ExtensionContext
  private readonly getMode: () => AgyMode
  private readonly unsubscribeBranch: () => void
  private disposed = false

  constructor(
    tui: TUI,
    theme: Theme,
    footerData: FooterDataSubset,
    ctx: ExtensionContext,
    getMode: () => AgyMode,
  ) {
    this.tui = tui
    this.theme = theme
    this.footerData = footerData
    this.ctx = ctx
    this.getMode = getMode
    this.unsubscribeBranch = footerData.onBranchChange(() =>
      this.tui.requestRender(),
    )
  }

  invalidate(): void {}

  dispose(): void {
    this.disposed = true
    this.unsubscribeBranch()
  }

  render(width: number): string[] {
    if (this.disposed) return []
    let pwd = '~'
    let sessionName: string | undefined
    let contextUsage: ReturnType<NonNullable<ExtensionContext['getContextUsage']>> | undefined
    let model: ExtensionContext['model'] | undefined
    let thinking = 'low'
    try {
      pwd = formatFooterCwd(this.ctx.cwd ?? process.cwd())
      sessionName = this.ctx.sessionManager?.getSessionName?.()
      contextUsage = this.ctx.getContextUsage?.()
      model = this.ctx.model
      thinking = this.ctx.thinkingLevel || 'low'
    } catch {
      return []
    }
    const branch = this.footerData.getGitBranch()
    if (branch) pwd = `${pwd} (${branch})`
    const cleanSessionName = sessionName ? sanitizeSingleLine(sessionName) : ''
    const rawPwdLine = cleanSessionName
      ? `${this.theme.fg('dim', `${pwd} • `)}${styleFooterSessionName(cleanSessionName, this.theme)}`
      : this.theme.fg('dim', pwd)
    const pwdLine = truncateToWidth(
      rawPwdLine,
      width,
      this.theme.fg('dim', '...'),
    )
    const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0
    const contextPctVal = contextUsage?.percent ?? 0
    const contextPct =
      contextUsage?.percent !== null && contextUsage?.percent !== undefined
        ? contextPctVal.toFixed(1)
        : '?'
    const contextDisplay =
      contextPct === '?'
        ? `?/${formatFooterTokens(contextWindow)}`
        : `${contextPct}%/${formatFooterTokens(contextWindow)}`
    const statsLeft =
      contextPctVal > 90
        ? this.theme.fg('error', contextDisplay)
        : contextPctVal > 70
          ? this.theme.fg('warning', contextDisplay)
          : this.theme.fg('dim', contextDisplay)

    const modelName = model?.id || 'no-model'
    const rightBase = `${modelName} • ${thinking}`
    const modelRight = this.theme.fg(
      'dim',
      model ? `(${model.provider}) ${rightBase}` : rightBase,
    )
    const statsLine = alignLeftRight(statsLeft, modelRight, width)

    const statuses = this.footerData.getExtensionStatuses()
    const agyStatus = statuses.get('agy')
    const extraStatuses = Array.from(statuses.entries())
      .filter(([key]) => key !== 'agy')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, val]) => sanitizeSingleLine(val))
      .filter(Boolean)
    const leftParts: string[] = []
    if (agyStatus) {
      const styledAgy = styleAgyQuotaStatus(agyStatus, this.theme)
      if (styledAgy) leftParts.push(styledAgy)
    }
    for (const val of extraStatuses) {
      leftParts.push(/\x1b\[/.test(val) ? val : this.theme.fg('dim', val))
    }
    const bottomLeft = leftParts.join(this.theme.fg('dim', ' · '))
    const bottomRight = styleAgyModeBadge(this.getMode(), this.theme)
    const bottomLine = alignLeftRight(bottomLeft, bottomRight, width)

    return [pwdLine, statsLine, bottomLine]
  }
}
