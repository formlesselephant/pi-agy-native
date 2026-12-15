/**
 * Antigravity plan quota reader (`agy -p /usage --output-format json`).
 * @module pi-agy-native/quota
 */

import type { CommandRunner } from './acp-client.ts'

export interface AccountInfo {
  email?: string
  plan?: string
  tierId?: string
}

export interface QuotaBucket {
  id: string
  name: string
  window: string
  remainingFraction?: number
  resetTime: string
}

export interface QuotaGroup {
  name: string
  description: string
  buckets: QuotaBucket[]
}

export interface QuotaSnapshot {
  status: 'ok' | 'error'
  updatedAt: string
  groups: QuotaGroup[]
  error?: string
  account?: AccountInfo
}

export function parseUsage(stdout: string): QuotaGroup[] {
  const parsed = JSON.parse(stdout) as {
    command?: { data?: { groups?: unknown[] } }
  }
  const groups = parsed.command?.data?.groups
  if (!Array.isArray(groups)) {
    throw new Error('agy /usage returned no quota groups')
  }
  return groups.map((raw) => {
    const group = raw as {
      name?: string
      description?: string
      buckets?: unknown[]
    }
    return {
      name: String(group.name ?? ''),
      description: String(group.description ?? ''),
      buckets: (Array.isArray(group.buckets) ? group.buckets : []).map((b) => {
        const bucket = b as Record<string, unknown>
        return {
          id: String(bucket.id ?? ''),
          name: String(bucket.name ?? ''),
          window: String(bucket.window ?? ''),
          remainingFraction:
            typeof bucket.remaining_fraction === 'number' &&
            Number.isFinite(bucket.remaining_fraction)
              ? bucket.remaining_fraction
              : undefined,
          resetTime: String(bucket.reset_time ?? ''),
        }
      }),
    }
  })
}

export class QuotaReader {
  private cached: QuotaSnapshot | undefined
  private cachedAt = 0
  private inflight: Promise<QuotaSnapshot> | undefined
  private readonly binary: () => string
  private readonly run: CommandRunner
  private readonly ttlMs: number

  constructor(binary: () => string, run: CommandRunner, ttlMs: number) {
    this.binary = binary
    this.run = run
    this.ttlMs = ttlMs
  }

  peek(maxAgeMs = this.ttlMs): QuotaSnapshot | undefined {
    return this.cached?.status === 'ok' &&
      Date.now() - this.cachedAt < Math.max(0, maxAgeMs)
      ? this.cached
      : undefined
  }

  get pending(): boolean {
    return this.inflight !== undefined
  }

  async read(force = false): Promise<QuotaSnapshot> {
    if (
      !force &&
      this.cached !== undefined &&
      Date.now() - this.cachedAt < this.ttlMs
    ) {
      return this.cached
    }
    this.inflight ??= this.fetch().finally(() => {
      this.inflight = undefined
    })
    return this.inflight
  }

  /**
   * Force a refresh only when there is no recent snapshot within `minAgeMs`.
   * Avoids redundant child spawns on rapid multi-turn bursts while still keeping
   * post-turn quota fresher than the full cache TTL.
   */
  async readWithCooldown(minAgeMs: number): Promise<QuotaSnapshot> {
    if (
      this.cached !== undefined &&
      Date.now() - this.cachedAt < Math.max(0, minAgeMs)
    ) {
      return this.cached
    }
    return this.read(true)
  }

  private async fetch(): Promise<QuotaSnapshot> {
    try {
      const binary = this.binary()
      const result = await this.run(
        [binary, '-p', '/usage', '--output-format', 'json'],
        45_000,
      )
      if (result.code !== 0) {
        throw new Error(
          `agy /usage failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim()}`,
        )
      }
      const snapshot: QuotaSnapshot = {
        status: 'ok',
        updatedAt: new Date().toISOString(),
        groups: parseUsage(result.stdout),
      }
      this.cached = snapshot
      this.cachedAt = Date.now()
      return snapshot
    } catch (error) {
      const snapshot: QuotaSnapshot = {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: this.cached?.groups ?? [],
        error: error instanceof Error ? error.message : String(error),
      }
      this.cached = snapshot
      this.cachedAt = Date.now()
      return snapshot
    }
  }
}
