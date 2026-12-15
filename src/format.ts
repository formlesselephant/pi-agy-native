/**
 * Quota and status formatting for pi-agy-native.
 * @module pi-agy-native/format
 */

import type { CatalogModel } from './catalog.ts'
import type { QuotaBucket, QuotaGroup, QuotaSnapshot } from './quota.ts'
import type {
  AgyMode,
  Effort,
  QuotaDisplay,
  ToolPermissionPolicy,
} from './types.ts'

export interface FormattedNotice {
  text: string
  level: 'info' | 'warning' | 'error'
}

export type ModelRef = string | { id?: string; name?: string }

export interface NativeStatusInfo {
  active: boolean
  connected: boolean
  busy: boolean
  binary?: string
  version?: string
  modelId?: string
  effort: Effort
  efforts?: readonly Effort[]
  mode: AgyMode
  toolPermission?: ToolPermissionPolicy
  sessionId?: string
  tierName?: string
  models: readonly CatalogModel[]
}

function clampFraction(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(1, value))
    : undefined
}

function normalizeModelText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function modelPhrases(model?: ModelRef): { id: string; phrases: string[] } {
  const id = typeof model === 'string' ? model : (model?.id ?? '')
  const name = typeof model === 'string' ? '' : (model?.name ?? '')
  const rawValues = [id, name].filter((value) => value.trim().length > 0)
  const phrases = new Set<string>()
  for (const raw of rawValues) {
    const normalized = normalizeModelText(raw)
    if (!normalized) continue
    phrases.add(normalized)
    const withoutEffort = normalized
      .replace(/\s+(?:low|medium|high|xhigh)$/, '')
      .trim()
    if (withoutEffort) phrases.add(withoutEffort)
  }
  return { id: id || name, phrases: [...phrases] }
}

export function matchingGroups(
  snapshot: QuotaSnapshot | undefined,
  model?: ModelRef,
): QuotaGroup[] {
  if (!snapshot || snapshot.status !== 'ok') return []
  const { id, phrases } = modelPhrases(model)
  if (phrases.length === 0) return snapshot.groups

  const exact = snapshot.groups.filter((group) => {
    const haystack = normalizeModelText(`${group.name} ${group.description}`)
    if (!haystack) return false
    return phrases.some((phrase) =>
      new RegExp(`(?:^|\\s)${escapeRegExp(phrase)}(?:$|\\s)`).test(haystack),
    )
  })
  if (exact.length > 0) return exact

  const family = /^(gemini|claude|gpt)(?:[-_\s]|$)/i.exec(id.trim())?.[1]
  if (!family) return []
  return snapshot.groups.filter((group) =>
    new RegExp(`\\b${family}\\b`, 'i').test(
      `${group.name} ${group.description}`,
    ),
  )
}

export function quotaForModel(
  snapshot: QuotaSnapshot,
  model?: ModelRef,
): { group: QuotaGroup; bucket: QuotaBucket; fraction: number } | undefined {
  let lowest: ReturnType<typeof quotaForModel>
  for (const group of matchingGroups(snapshot, model)) {
    for (const bucket of group.buckets) {
      const fraction = clampFraction(bucket.remainingFraction)
      if (fraction === undefined) continue
      if (!lowest || fraction < lowest.fraction) {
        lowest = { group, bucket, fraction }
      }
    }
  }
  return lowest
}

export function displayFraction(
  remainingFraction: number,
  display: QuotaDisplay = 'remaining',
): number {
  return display === 'used' ? 1 - remainingFraction : remainingFraction
}

function formatStatusPercent(
  fraction: number | undefined,
  display: QuotaDisplay,
): string {
  if (fraction === undefined) return '-%'
  return `${Math.round(displayFraction(fraction, display) * 100)}%`
}

export function formatQuotaStatus(
  snapshot: QuotaSnapshot | undefined,
  model?: ModelRef,
  display: QuotaDisplay = 'remaining',
): string {
  let fiveHour: number | undefined
  let weekly: number | undefined
  for (const group of matchingGroups(snapshot, model)) {
    for (const bucket of group.buckets) {
      const fraction = clampFraction(bucket.remainingFraction)
      if (fraction === undefined) continue
      const window = bucket.window.trim().toLowerCase()
      if (window === '5h') {
        fiveHour = fiveHour === undefined ? fraction : Math.min(fiveHour, fraction)
      } else if (window === 'weekly') {
        weekly = weekly === undefined ? fraction : Math.min(weekly, fraction)
      }
    }
  }
  return `AGY 5h ${formatStatusPercent(fiveHour, display)} · 7d ${formatStatusPercent(weekly, display)}`
}

function resetCountdown(resetTime: string, now: number): string {
  const reset = Date.parse(resetTime)
  if (!Number.isFinite(reset)) return 'reset time unavailable'
  if (reset <= now) return 'resetting soon'
  const minutes = Math.floor((reset - now) / 60_000)
  if (minutes === 0) return 'resets in <1m'
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return `resets in ${Math.floor(hours / 24)}d ${hours % 24}h`
  if (hours > 0) return `resets in ${hours}h ${minutes % 60}m`
  return `resets in ${minutes}m`
}

export function formatQuota(
  snapshot: QuotaSnapshot,
  now = Date.now(),
  display: QuotaDisplay = 'remaining',
): FormattedNotice {
  const stale = snapshot.status === 'error' && snapshot.groups.length > 0
  const lines = [`Antigravity Quota (${display})${stale ? ' (stale)' : ''}`]
  let level: FormattedNotice['level'] =
    snapshot.status === 'error' ? 'error' : 'info'
  if (snapshot.status === 'error') {
    lines.push(`✖ Error: ${snapshot.error || 'Quota request failed.'}`)
  }
  if (snapshot.groups.length === 0 && snapshot.status !== 'error') {
    lines.push('No quota data available.')
  }
  for (const group of snapshot.groups) {
    lines.push('', `  ${group.name || 'Unnamed model group'}`)
    if (group.description) {
      lines.push(
        `    ${group.description.replace(/^Models within this group:\s*/i, '')}`,
      )
    }
    if (group.buckets.length === 0) lines.push('    No quota windows available.')
    for (const bucket of group.buckets) {
      const fraction = clampFraction(bucket.remainingFraction)
      const shown =
        fraction === undefined ? undefined : displayFraction(fraction, display)
      const filled = shown === undefined ? 0 : Math.round(shown * 12)
      const bar = '█'.repeat(filled) + '░'.repeat(12 - filled)
      const percent =
        shown === undefined ? 'n/a' : `${Math.round(shown * 100)}%`
      const label = (
        bucket.window ||
        bucket.name ||
        bucket.id ||
        'quota'
      ).padEnd(7)
      const reset = bucket.resetTime
        ? ` · ${resetCountdown(bucket.resetTime, now)}`
        : ''
      lines.push(`    ${label} [${bar}] ${percent.padStart(4)}${reset}`)
      if (fraction !== undefined) {
        if (fraction <= 0.05) level = 'error'
        else if (fraction <= 0.2 && level !== 'error') level = 'warning'
      }
    }
  }
  return { text: lines.join('\n'), level }
}

export function formatNativeStatus(info: NativeStatusInfo): FormattedNotice {
  const stateLabel = !info.active
    ? '○ off (Pi native mode)'
    : info.busy
      ? '● running turn'
      : info.connected
        ? '● on (connected)'
        : '○ on (lazy — connects on first prompt)'
  const effortDetail =
    info.efforts && info.efforts.length > 0
      ? `effort: ${info.effort} · supports: ${info.efforts.join('/')}`
      : `effort: ${info.effort}`
  const lines = [
    `Antigravity Native (pi-agy-native) · ${stateLabel}`,
    `  Binary:     ${info.binary ? `${info.version || 'unknown'} (${info.binary})` : 'not resolved yet'}`,
    `  Model:      ${info.modelId ?? 'none'} (${effortDetail})`,
    `  Mode:       ${info.mode}`,
    `  Permission: ${info.toolPermission ?? 'request-review (CLI default)'}`,
    `  ACP Sess:   ${info.sessionId ?? 'not started'}`,
  ]
  if (info.tierName) lines.push(`  Plan Tier:  ${info.tierName}`)
  if (info.models.length > 0) {
    lines.push(
      `  Models:     ${info.models.map((m) => m.id).join(', ')}`,
    )
  }
  return { text: lines.join('\n'), level: 'info' }
}

export function formatAgyHelp(): string {
  return [
    'Antigravity Native (/agy) commands:',
    '  /agy on                       Enable AGY mode (default gemini-4-hydrogen · low, auto)',
    '  /agy off                      Disable AGY mode and restore your Pi model',
    '  /agy model [id] [effort]      Pick or switch agy/* model & thinking depth (Shift+Tab also cycles effort)',
    '  /agy mode [name]              Set AGY mode: default | accept-edits | auto | plan',
    '  /agy permission [policy]      Set CLI toolPermission: always-proceed | request-review | strict | proceed-in-sandbox',
    '  /agy quota [remaining|used]   Refresh quota details or switch status bar mode',
    '  /agy status                   Show connection, model, mode, permissions, and session ID',
    '  /agy new                      Reset backend ACP conversation for the next prompt',
    '  /agy resume [last|all|query]  Resume an AGY-only session (filters out regular Pi sessions)',
    '  /agy stop                     Cancel the currently running AGY turn',
    '  /agy reset                    Restart the background agy acp process',
    '  /agy help                     Show this help message',
  ].join('\n')
}
