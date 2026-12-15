/**
 * Interactive Pi permission prompt handler for ACP `session/request_permission`.
 * @module pi-agy-native/permission
 */

import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import type { AcpPermissionOutcome, AcpPermissionRequest } from './types.ts'

function truncate(text: string, maxLen: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  return singleLine.length > maxLen
    ? `${singleLine.slice(0, maxLen - 1)}…`
    : singleLine
}

/** Format a concise human-readable detail line from a toolCall's rawInput. */
export function summarizePermissionToolCall(
  toolCall: AcpPermissionRequest['toolCall'],
): string {
  if (!toolCall) return 'Unknown tool'
  const name = toolCall.name || toolCall.kind || 'tool'
  const title = toolCall.title?.trim()
  const raw =
    toolCall.rawInput !== null &&
    typeof toolCall.rawInput === 'object' &&
    !Array.isArray(toolCall.rawInput)
      ? (toolCall.rawInput as Record<string, unknown>)
      : undefined
  const detailCandidate =
    (typeof raw?.CommandLine === 'string' && raw.CommandLine) ||
    (typeof raw?.command === 'string' && raw.command) ||
    (typeof raw?.Path === 'string' && raw.Path) ||
    (typeof raw?.TargetFile === 'string' && raw.TargetFile) ||
    (typeof raw?.path === 'string' && raw.path) ||
    toolCall.locations?.[0]?.path ||
    title
  if (detailCandidate) {
    return `${name}: ${truncate(detailCandidate, 120)}`
  }
  if (raw && Object.keys(raw).length > 0) {
    return `${name}: ${truncate(JSON.stringify(raw), 120)}`
  }
  return name
}

/**
 * Prompt the user in Pi's selector UI for one ACP permission request.
 */
export async function promptPermission(
  ui: ExtensionUIContext | undefined,
  request: AcpPermissionRequest,
  signal?: AbortSignal,
): Promise<AcpPermissionOutcome> {
  if (
    signal?.aborted ||
    !ui ||
    typeof ui.select !== 'function' ||
    request.options.length === 0
  ) {
    return { outcome: 'cancelled' }
  }
  const summary = summarizePermissionToolCall(request.toolCall)
  const labels = request.options.map((opt, index) => {
    const label = opt.name?.trim() || opt.kind || opt.optionId
    return `${index + 1}. ${label}`
  })
  let chosen: string | undefined
  try {
    chosen = await ui.select(
      `AGY Permission Required — ${summary}`,
      labels,
      signal ? { signal } : undefined,
    )
  } catch {
    return { outcome: 'cancelled' }
  }
  if (signal?.aborted || chosen === undefined) {
    return { outcome: 'cancelled' }
  }
  const pickedIndex = labels.indexOf(chosen)
  const option = pickedIndex >= 0 ? request.options[pickedIndex] : undefined
  if (!option) return { outcome: 'cancelled' }
  return { outcome: 'selected', optionId: option.optionId }
}
