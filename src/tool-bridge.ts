/**
 * Normalize ACP tool calls to Pi canonical names/args and emit live events for `pi-visor`.
 * @module pi-agy-native/tool-bridge
 */

export const PI_VISOR_EXTERNAL_TOOL_CHANNEL = 'pi-visor:external-tool'
export const MAX_PERSISTED_STRING = 24 * 1024

import type { Json, ToolCallRecord, ToolStatus } from './types.ts'

export interface ExternalToolEvent {
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  status: ToolCallRecord['status']
  outputText?: string
  exitCode?: number
  isError: boolean
  durationMs?: number
  timestamp?: number
  argsSummary?: string
}

const ACP_TO_PI_TOOL_NAME: Record<string, string> = {
  run_command: 'bash',
  execute_command: 'bash',
  shell: 'bash',
  bash: 'bash',
  powershell: 'powershell',
  read_file: 'read',
  view_file: 'read',
  view_file_outline: 'read',
  view_code_item: 'read',
  read: 'read',
  write_file: 'write',
  write_to_file: 'write',
  create_file: 'write',
  write: 'write',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  edit: 'edit',
  list_dir: 'ls',
  list_directory: 'ls',
  ls: 'ls',
  find_by_name: 'find',
  find_files: 'find',
  find: 'find',
  grep_search: 'grep',
  search_code: 'grep',
  grep: 'grep',
  search_web: 'web_search',
  web_search: 'web_search',
  read_url_content: 'web_fetch',
  fetch_url: 'web_fetch',
  web_fetch: 'web_fetch',
  ask_question: 'ask_user_question',
  ask_user_question: 'ask_user_question',
}

const ACP_KIND_TO_PI_TOOL: Record<string, string> = {
  execute: 'bash',
  read: 'read',
  edit: 'edit',
  search: 'grep',
  fetch: 'web_fetch',
}

function firstNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate
    }
  }
  return undefined
}

/** Map ACP tool identifiers/kinds to Pi canonical tool names while preserving unknown/MCP names. */
export function mapAcpToolName(rawName?: string, kind?: string): string {
  const cleaned = typeof rawName === 'string' ? rawName.trim() : ''
  const lower = cleaned.toLowerCase()
  if (lower && ACP_TO_PI_TOOL_NAME[lower]) {
    return ACP_TO_PI_TOOL_NAME[lower]
  }
  if ((!cleaned || lower === 'tool') && typeof kind === 'string') {
    const byKind = ACP_KIND_TO_PI_TOOL[kind.trim().toLowerCase()]
    if (byKind) return byKind
  }
  return cleaned || 'tool'
}

/** Determine whether a normalized ACP tool invocation ended with an error. */
export function isAcpToolError(
  status: ToolCallRecord['status'] | ToolStatus,
  exitCode?: number,
): boolean {
  return (
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'interrupted' ||
    (typeof exitCode === 'number' && exitCode !== 0)
  )
}

/**
 * Populate standard Pi tool argument fields alongside raw ACP input so native renderers
 * (`read`, `write`, `edit`, `bash`, `ls`, `find`, `grep`) and `pi-visor` summarize cleanly.
 */
export function normalizeAcpToolArgs(
  canonicalName: string,
  rawArgs?: Record<string, unknown>,
  locations?: string[],
  fallbackSummary?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = rawArgs ? { ...rawArgs } : {}

  const path = firstNonEmptyString(
    out.path,
    out.file_path,
    out.file,
    out.AbsolutePath,
    out.TargetFile,
    out.Path,
    out.DirectoryPath,
    out.SearchDirectory,
    out.SearchPath,
    locations?.[0],
  )
  if (path && out.path === undefined) out.path = path

  if (canonicalName === 'bash' || canonicalName === 'powershell') {
    const command = firstNonEmptyString(
      out.command,
      out.CommandLine,
      out.commandLine,
      out.cmd,
      fallbackSummary,
    )
    if (command && out.command === undefined) out.command = command
  } else if (canonicalName === 'write') {
    const content =
      typeof out.content === 'string'
        ? out.content
        : typeof out.Content === 'string'
          ? out.Content
          : typeof out.CodeContent === 'string'
            ? out.CodeContent
            : undefined
    if (content !== undefined && out.content === undefined) out.content = content
  } else if (canonicalName === 'edit') {
    if (
      !Array.isArray(out.edits) &&
      typeof out.oldText !== 'string' &&
      Array.isArray(out.ReplacementChunks)
    ) {
      const edits = out.ReplacementChunks.flatMap((chunk) => {
        if (!chunk || typeof chunk !== 'object') return []
        const c = chunk as Record<string, unknown>
        if (
          typeof c.TargetContent === 'string' &&
          typeof c.ReplacementContent === 'string'
        ) {
          return [{ oldText: c.TargetContent, newText: c.ReplacementContent }]
        }
        return []
      })
      if (edits.length > 0) out.edits = edits
    }
    if (
      typeof out.oldText !== 'string' &&
      typeof out.Target === 'string' &&
      typeof out.Replacement === 'string'
    ) {
      out.oldText = out.Target
      out.newText = out.Replacement
    }
  } else if (canonicalName === 'read') {
    const startLine =
      typeof out.StartLine === 'number' && Number.isFinite(out.StartLine)
        ? out.StartLine
        : undefined
    const endLine =
      typeof out.EndLine === 'number' && Number.isFinite(out.EndLine)
        ? out.EndLine
        : undefined
    if (startLine !== undefined && out.offset === undefined) {
      out.offset = startLine
      if (endLine !== undefined && endLine >= startLine && out.limit === undefined) {
        out.limit = endLine - startLine + 1
      }
    }
  } else if (canonicalName === 'grep') {
    const pattern = firstNonEmptyString(out.pattern, out.Pattern, out.Query, out.query)
    if (pattern && out.pattern === undefined) out.pattern = pattern
  } else if (canonicalName === 'find') {
    const pattern = firstNonEmptyString(out.pattern, out.Pattern)
    if (pattern && out.pattern === undefined) out.pattern = pattern
  } else if (canonicalName === 'web_search' || canonicalName === 'google_search') {
    const query = firstNonEmptyString(out.query, out.Query, fallbackSummary)
    if (query && out.query === undefined) out.query = query
  } else if (canonicalName === 'web_fetch') {
    const url = firstNonEmptyString(out.url, out.Url, out.URL, fallbackSummary)
    if (url && out.url === undefined) out.url = url
  }

  return out
}

function truncateDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_PERSISTED_STRING
      ? `${value.slice(0, MAX_PERSISTED_STRING)}…`
      : value
  }
  if (depth >= 4 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => truncateDeep(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = truncateDeep(v, depth + 1)
  }
  return out
}

/** Bound persisted argument payloads so session JSONL files remain compact. */
export function compactPersistedToolArgs(
  args: Record<string, unknown>,
): Record<string, unknown> {
  return truncateDeep(args) as Record<string, unknown>
}

/**
 * Bound tool output text and report whether truncation occurred.
 * - `outputTruncated: true` when the string exceeded `maxLength` (we truncated it);
 * - `outputTruncated: false` only when the caller confirmed completeness;
 * - `outputTruncated: undefined` (field omitted) when completeness is unknown,
 *   e.g. legacy records or upstream providers that may already have cut output.
 */
export function normalizeToolOutput(
  outputText: string | undefined,
  explicitTruncated?: boolean,
  maxLength = MAX_PERSISTED_STRING,
): { outputText?: string; outputTruncated?: boolean } {
  if (typeof outputText !== 'string') {
    return explicitTruncated !== undefined
      ? { outputTruncated: explicitTruncated }
      : {}
  }
  if (outputText.length > maxLength) {
    return {
      outputText: `${outputText.slice(0, maxLength)}…`,
      outputTruncated: true,
    }
  }
  return {
    outputText,
    ...(explicitTruncated !== undefined ? { outputTruncated: explicitTruncated } : {}),
  }
}

function toJsonValue(value: unknown, depth = 0): Json | undefined {
  if (value === null) return null
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    return value.length > MAX_PERSISTED_STRING
      ? `${value.slice(0, MAX_PERSISTED_STRING)}…`
      : value
  }
  if (depth >= 5) return undefined
  if (Array.isArray(value)) {
    const out: Json[] = []
    for (const item of value) {
      const converted = toJsonValue(item, depth + 1)
      out.push(converted === undefined ? null : converted)
    }
    return out
  }
  if (typeof value === 'object') {
    const out: { [key: string]: Json } = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const converted = toJsonValue(v, depth + 1)
      if (converted !== undefined) {
        out[k] = converted
      }
    }
    return out
  }
  return undefined
}

/** Convert arbitrary tool argument maps into a clean JSON-only object for API v2 snapshots. */
export function sanitizeJsonArgs(
  args: Record<string, unknown> | undefined,
): { [key: string]: Json } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {}
  const converted = toJsonValue(args, 0)
  return converted && typeof converted === 'object' && !Array.isArray(converted)
    ? converted
    : {}
}

