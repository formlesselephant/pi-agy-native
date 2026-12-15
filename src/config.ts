/**
 * Configuration paths and atomic preference readers/writers for pi-agy-native
 * and the user's native Antigravity CLI settings.
 * @module pi-agy-native/config
 */

import { randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  AGY_MODES,
  DEFAULT_QUOTA_DISPLAY,
  EFFORTS,
  QUOTA_DISPLAY_MODES,
  TOOL_PERMISSIONS,
  type AgyMode,
  type Effort,
  type QuotaDisplay,
  type ToolPermissionPolicy,
} from './types.ts'

export const PROVIDER_ID = 'agy'
export const PROVIDER_NAME = 'Antigravity Native'
export const DEFAULT_AGY_MODEL_ID = 'gemini-4-hydrogen'
export const DEFAULT_AGY_MODE: AgyMode = 'auto'
export const DEFAULT_EFFORT: Effort = 'low'
export const QUOTA_TTL_MS = 120_000

const SETTINGS_FILE = 'settings.json'

export function asEffort(value: string | undefined): Effort | undefined {
  return EFFORTS.includes(value as Effort) ? (value as Effort) : undefined
}

export function asAgyMode(value: string | undefined): AgyMode | undefined {
  const normalized = value?.trim().toLowerCase()
  return AGY_MODES.includes(normalized as AgyMode)
    ? (normalized as AgyMode)
    : undefined
}

export function asToolPermission(
  value: string | undefined,
): ToolPermissionPolicy | undefined {
  const normalized = value?.trim().toLowerCase()
  return TOOL_PERMISSIONS.includes(normalized as ToolPermissionPolicy)
    ? (normalized as ToolPermissionPolicy)
    : undefined
}

export function asQuotaDisplay(
  value: string | undefined,
): QuotaDisplay | undefined {
  const normalized = value?.trim().toLowerCase()
  return QUOTA_DISPLAY_MODES.includes(normalized as QuotaDisplay)
    ? (normalized as QuotaDisplay)
    : undefined
}

export function defaultNativeCacheDir(userHome: string = homedir()): string {
  return (
    process.env.PI_AGY_NATIVE_CACHE ||
    join(userHome, '.pi', 'agent', 'cache', 'pi-agy-native')
  )
}

export function agyCliSettingsPath(userHome: string = homedir()): string {
  return join(userHome, '.gemini', 'antigravity-cli', SETTINGS_FILE)
}

export function readJson(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export function writeJsonAtomic(
  path: string,
  data: Record<string, unknown>,
): boolean {
  const dir = dirname(path)
  const tempPath = join(dir, `.${SETTINGS_FILE}.${process.pid}.${randomUUID()}.tmp`)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`)
    renameSync(tempPath, path)
    return true
  } catch {
    try {
      unlinkSync(tempPath)
    } catch {
      // Best-effort temp cleanup.
    }
    return false
  }
}

export function readQuotaDisplayPreference(
  cacheDir: string = defaultNativeCacheDir(),
): QuotaDisplay {
  const settings = readJson(join(cacheDir, SETTINGS_FILE))
  return (
    (typeof settings.quotaDisplay === 'string'
      ? asQuotaDisplay(settings.quotaDisplay)
      : undefined) ?? DEFAULT_QUOTA_DISPLAY
  )
}

export function writeQuotaDisplayPreference(
  quotaDisplay: QuotaDisplay,
  cacheDir: string = defaultNativeCacheDir(),
): boolean {
  const path = join(cacheDir, SETTINGS_FILE)
  const existing = readJson(path)
  return writeJsonAtomic(path, { ...existing, quotaDisplay })
}

export function readAgyToolPermission(
  userHome: string = homedir(),
): ToolPermissionPolicy | undefined {
  const settings = readJson(agyCliSettingsPath(userHome))
  return typeof settings.toolPermission === 'string'
    ? asToolPermission(settings.toolPermission)
    : undefined
}

export function writeAgyToolPermission(
  toolPermission: ToolPermissionPolicy,
  userHome: string = homedir(),
): boolean {
  const path = agyCliSettingsPath(userHome)
  const existing = readJson(path)
  return writeJsonAtomic(path, { ...existing, toolPermission })
}
