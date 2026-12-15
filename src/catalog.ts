/**
 * Antigravity native model catalog synced with live ACP `configOptions` and
 * `availableModels`, mapped to Pi's `agy` provider group.
 * @module pi-agy-native/catalog
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  DEFAULT_EFFORTS,
  EFFORTS,
  type AcpConfigOption,
  type AcpTierInfo,
  type Effort,
} from './types.ts'

export interface CatalogModel {
  id: string
  name: string
}

export interface AvailableModel {
  modelId: string
  name?: string
}

export interface PiProviderModelEntry {
  id: string
  name: string
  reasoning: boolean
  thinkingLevelMap?: {
    off?: string | null
    minimal?: string | null
    low?: string | null
    medium?: string | null
    high?: string | null
    xhigh?: string | null
    max?: string | null
  }
  input: ['text', 'image']
  cost: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }
  contextWindow: number
  maxTokens: number
}

export const FALLBACK_MODELS: readonly CatalogModel[] = [
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B' },
]

const FIXED_EFFORT = /-(low|medium|high|xhigh)$/
const DEFAULT_CONTEXT_WINDOW = 1_048_576
const DEFAULT_MAX_TOKENS = 64_000

function normalizeTier(
  tier: AcpTierInfo | undefined,
): { id?: string; name: string } | undefined {
  const name = typeof tier?.name === 'string' ? tier.name.trim() : ''
  if (!name) return undefined
  const id = typeof tier?.id === 'string' ? tier.id.trim() : ''
  return { name, ...(id ? { id } : {}) }
}

export function nearestEffort(
  wanted: Effort,
  offered: readonly Effort[],
): Effort {
  if (offered.includes(wanted)) return wanted
  const distance = (effort: Effort): number =>
    Math.abs(EFFORTS.indexOf(effort) - EFFORTS.indexOf(wanted))
  let best: Effort | undefined
  for (const effort of offered) {
    if (best === undefined || distance(effort) < distance(best)) best = effort
  }
  return best ?? wanted
}

export function mapPiThinkingToEffort(
  thinkingLevel: string | undefined,
  defaultEffort: Effort,
): Effort {
  switch (thinkingLevel) {
    case 'off':
    case 'minimal':
    case 'low':
      return 'low'
    case 'medium':
      return 'medium'
    case 'high':
      return 'high'
    case 'xhigh':
      return 'xhigh'
    default:
      return defaultEffort
  }
}

export class ModelCatalog {
  private models: CatalogModel[] = [...FALLBACK_MODELS]
  private tierInfo: { id?: string; name: string } | undefined
  private efforts: Effort[] = [...DEFAULT_EFFORTS]
  private byModel = new Map<string, Effort[]>()
  private available: readonly AvailableModel[] | undefined
  private loaded = false
  observed = false
  private readonly cachePath: string

  constructor(cachePath: string) {
    this.cachePath = cachePath
  }

  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    const cached = this.load()
    if (cached) this.models = cached
  }

  list(): readonly CatalogModel[] {
    this.ensureLoaded()
    return this.models
  }

  tier(): Readonly<{ id?: string; name: string }> | undefined {
    this.ensureLoaded()
    return this.tierInfo
  }

  effortList(): readonly Effort[] {
    this.ensureLoaded()
    return this.efforts
  }

  fixedEffort(id: string): Effort | undefined {
    const match = FIXED_EFFORT.exec(id)
    return match === null ? undefined : (match[1] as Effort)
  }

  effortsFor(id: string): readonly Effort[] {
    this.ensureLoaded()
    const observed = this.byModel.get(id)
    if (observed !== undefined) return observed
    return this.fixedEffort(id) === undefined ? this.efforts : []
  }

  resolveTarget(
    modelId: string,
    piThinkingLevel: string | undefined,
    defaultEffort: Effort,
  ): { familyId: string; effort?: Effort } {
    this.ensureLoaded()
    const fixed = this.fixedEffort(modelId)
    if (fixed !== undefined && this.models.some((m) => m.id === modelId)) {
      return { familyId: modelId }
    }
    const offered = this.effortsFor(modelId)
    if (offered.length === 0) return { familyId: modelId }
    const wanted = mapPiThinkingToEffort(piThinkingLevel, defaultEffort)
    return { familyId: modelId, effort: nearestEffort(wanted, offered) }
  }

  toProviderModels(): PiProviderModelEntry[] {
    this.ensureLoaded()
    return this.models.map((model) => {
      const efforts = this.effortsFor(model.id)
      const reasoning = efforts.length > 0
      return {
        id: model.id,
        name: model.name,
        reasoning,
        ...(reasoning
          ? {
              thinkingLevelMap: {
                off: null,
                minimal: null,
                low: efforts.includes('low') ? 'low' : null,
                medium: efforts.includes('medium') ? 'medium' : null,
                high: efforts.includes('high') ? 'high' : null,
                xhigh: efforts.includes('xhigh') ? 'xhigh' : null,
                max: null,
              },
            }
          : {}),
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: DEFAULT_CONTEXT_WINDOW,
        maxTokens: DEFAULT_MAX_TOKENS,
      }
    })
  }

  observe(
    options: readonly AcpConfigOption[] | undefined,
    available?: readonly AvailableModel[] | undefined,
    tier?: AcpTierInfo,
  ): boolean {
    this.ensureLoaded()
    const nextTier = normalizeTier(tier)
    const tierChanged =
      nextTier !== undefined &&
      JSON.stringify(nextTier) !== JSON.stringify(this.tierInfo)
    if (tierChanged) this.tierInfo = nextTier
    if (available !== undefined && available.length > 0) {
      this.available = available
    }
    if (options === undefined) {
      if (tierChanged) this.save()
      return false
    }
    const modelOption = options.find(
      (o) => o.id === 'model' || o.category === 'model',
    )
    const levelOption = options.find(
      (o) => o.id === 'thought_level' || o.category === 'thought_level',
    )
    const beforeEfforts = JSON.stringify(this.efforts)
    const beforeModelEfforts = JSON.stringify(
      this.models.map((m) => this.effortsFor(m.id)),
    )
    if (levelOption?.options !== undefined) {
      const offered = levelOption.options
        .map((o) => o.value)
        .filter((v): v is Effort => (EFFORTS as readonly string[]).includes(v))
      if (offered.length > 0) {
        this.efforts =
          this.byModel.size > 0
            ? EFFORTS.filter(
                (e) => this.efforts.includes(e) || offered.includes(e),
              )
            : EFFORTS.filter((e) => offered.includes(e))
      }
    }
    const next = modelOption?.options?.length
      ? modelOption.options.map((o) => ({
          id: o.value,
          name: o.name ?? o.value,
        }))
      : this.models
    this.observed = true
    const changed = JSON.stringify(next) !== JSON.stringify(this.models)
    if (changed) this.models = next
    const derivedChanged = this.deriveEfforts()
    if (this.byModel.size > 0) {
      const union = EFFORTS.filter((e) =>
        [...this.byModel.values()].some((efforts) => efforts.includes(e)),
      )
      if (union.length > 0) this.efforts = union
    }
    const afterModelEfforts = JSON.stringify(
      this.models.map((m) => this.effortsFor(m.id)),
    )
    const effortsChanged =
      derivedChanged ||
      beforeModelEfforts !== afterModelEfforts ||
      beforeEfforts !== JSON.stringify(this.efforts)
    if (changed || effortsChanged || tierChanged) this.save()
    return changed || effortsChanged
  }

  private deriveEfforts(): boolean {
    if (this.available === undefined) return false
    let changed = false
    for (const model of this.models) {
      const offered = EFFORTS.filter((effort) =>
        this.available!.some(
          (entry) => entry.modelId === `${model.id}-${effort}`,
        ),
      )
      if (offered.length > 0) {
        if (
          JSON.stringify(this.byModel.get(model.id)) !== JSON.stringify(offered)
        ) {
          this.byModel.set(model.id, offered)
          changed = true
        }
        continue
      }
      const present = this.available.some((entry) => entry.modelId === model.id)
      if (!present) continue
      if (this.byModel.get(model.id)?.length !== 0) {
        this.byModel.set(model.id, [])
        changed = true
      }
    }
    return changed
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true })
      writeFileSync(
        this.cachePath,
        `${JSON.stringify(
          {
            models: this.models,
            efforts: this.efforts,
            byModel: Object.fromEntries(this.byModel),
            tier: this.tierInfo,
          },
          null,
          2,
        )}\n`,
      )
    } catch {
      // Cache write failure only affects cold-start speed.
    }
  }

  private load(): CatalogModel[] | undefined {
    if (!existsSync(this.cachePath)) return undefined
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as {
        models?: CatalogModel[]
        efforts?: string[]
        byModel?: Record<string, string[]>
        tier?: AcpTierInfo
      }
      this.tierInfo = normalizeTier(parsed.tier)
      if (Array.isArray(parsed.efforts)) {
        const efforts = parsed.efforts.filter((v): v is Effort =>
          (EFFORTS as readonly string[]).includes(v),
        )
        if (efforts.length > 0) this.efforts = efforts
      }
      if (parsed.byModel !== null && typeof parsed.byModel === 'object') {
        for (const [id, values] of Object.entries(parsed.byModel)) {
          if (!Array.isArray(values)) continue
          const efforts = values.filter((v): v is Effort =>
            (EFFORTS as readonly string[]).includes(v),
          )
          this.byModel.set(id, efforts)
        }
      }
      const models = Array.isArray(parsed.models)
        ? parsed.models.filter(
            (m) => typeof m?.id === 'string' && typeof m?.name === 'string',
          )
        : []
      return models.length > 0 ? models : undefined
    } catch {
      return undefined
    }
  }
}
