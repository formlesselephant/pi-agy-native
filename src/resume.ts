/**
 * Session discovery, AGY-only filtering, and choice formatting for `/agy resume`.
 * @module pi-agy-native/resume
 */

import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import {
  parseSessionEntries,
  type SessionInfo,
} from '@earendil-works/pi-coding-agent'

export interface AgyResumeArgs {
  scope: 'cwd' | 'all'
  mode: 'pick' | 'last' | 'query'
  query?: string
}

export interface ResumeChoice {
  label: string
  session: SessionInfo
}

/** Parse `/agy resume` tokens into scope, mode, and optional search query. */
export function parseAgyResumeArgs(tokens: readonly string[]): AgyResumeArgs {
  const first = tokens[0]?.toLowerCase()
  const scope: 'cwd' | 'all' = first === 'all' ? 'all' : 'cwd'
  const rest = scope === 'all' ? tokens.slice(1) : [...tokens]

  if (rest.length === 0) {
    return { scope, mode: 'pick' }
  }
  const head = rest[0]?.toLowerCase()
  if (rest.length === 1 && (head === 'last' || head === 'latest')) {
    return { scope, mode: 'last' }
  }
  return { scope, mode: 'query', query: rest.join(' ') }
}

/** Return synchronous argument completions for `/agy resume`. */
export function completeResumeArguments(
  parts: readonly string[],
  endsWithSpace: boolean,
): Array<{ value: string; label: string; description?: string }> {
  if (parts.length === 1 && endsWithSpace) {
    return [
      {
        value: 'resume last',
        label: 'last',
        description: 'Resume the most recent AGY session in this folder',
      },
      {
        value: 'resume all',
        label: 'all',
        description: 'Browse AGY sessions across all folders',
      },
    ]
  }

  if (parts.length === 2 && !endsWithSpace) {
    const needle = (parts[1] ?? '').toLowerCase()
    const options = [
      {
        value: 'resume last',
        label: 'last',
        description: 'Resume the most recent AGY session in this folder',
      },
      {
        value: 'resume all',
        label: 'all',
        description: 'Browse AGY sessions across all folders',
      },
    ]
    return options.filter((opt) => opt.label.startsWith(needle))
  }

  if (
    parts[1]?.toLowerCase() === 'all' &&
    ((parts.length === 2 && endsWithSpace) || (parts.length === 3 && !endsWithSpace))
  ) {
    const needle = (parts[2] ?? '').toLowerCase()
    if ('last'.startsWith(needle)) {
      return [
        {
          value: 'resume all last',
          label: 'last',
          description: 'Most recent AGY session across all folders',
        },
      ]
    }
  }

  return []
}

/**
 * Check whether a Pi `.jsonl` session file belongs to AGY by running the same
 * branch classifier after a quick string prefilter.
 */
export function isAgySessionFile(
  sessionPath: string,
  isAgyEntries: (entries: readonly unknown[]) => boolean,
  markers: readonly string[],
): boolean {
  let raw: string
  try {
    raw = readFileSync(sessionPath, 'utf8')
  } catch {
    return false
  }
  if (!markers.some((marker) => raw.includes(marker))) {
    return false
  }
  try {
    const entries = parseSessionEntries(raw)
    return isAgyEntries(entries)
  } catch {
    return false
  }
}

/** Filter a session list down to AGY-only sessions sorted newest first. */
export function filterAgySessions(
  sessions: readonly SessionInfo[],
  isAgySession: (info: SessionInfo) => boolean,
  query?: string,
): SessionInfo[] {
  const needle = query?.trim().toLowerCase() ?? ''
  return sessions
    .filter((info) => isAgySession(info))
    .sort((a, b) => b.modified.getTime() - a.modified.getTime())
    .filter((info) => {
      if (!needle) return true
      const haystack = [info.name, info.firstMessage, info.id, info.cwd]
        .filter(Boolean)
        .join('\n')
        .toLowerCase()
      return haystack.includes(needle)
    })
}

/** Format a compact relative age string for `/agy resume` choices. */
export function formatRelativeAge(date: Date, now = Date.now()): string {
  const diffMs = Math.max(0, now - date.getTime())
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days}d`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months}mo`
  return `${Math.floor(months / 12)}y`
}

function truncateText(text: string, maxLen: number): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, Math.max(1, maxLen - 1))}…`
}

/** Build unique, readable select labels mapped back to their `SessionInfo`. */
export function formatResumeChoiceLabels(
  sessions: readonly SessionInfo[],
  options: { currentPath?: string; showCwd?: boolean; now?: number } = {},
): ResumeChoice[] {
  const now = options.now ?? Date.now()
  const baseLabels = sessions.map((session) => {
    const rawTitle =
      session.name?.trim() || session.firstMessage?.trim() || session.id
    const title = truncateText(rawTitle, 56)
    const msgLabel = `${session.messageCount} ${session.messageCount === 1 ? 'msg' : 'msgs'}`
    const age = formatRelativeAge(session.modified, now)
    const folder =
      options.showCwd && session.cwd ? ` · ${basename(session.cwd) || session.cwd}` : ''
    const current = session.path === options.currentPath ? ' (current)' : ''
    return {
      session,
      label: `${title}${current} · ${msgLabel} · ${age}${folder}`,
    }
  })

  const counts = new Map<string, number>()
  for (const item of baseLabels) {
    counts.set(item.label, (counts.get(item.label) ?? 0) + 1)
  }

  return baseLabels.map((item) =>
    (counts.get(item.label) ?? 0) > 1
      ? {
          session: item.session,
          label: `${item.label} · ${item.session.id.slice(0, 8)}`,
        }
      : item,
  )
}
