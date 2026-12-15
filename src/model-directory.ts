import { EFFORTS, type AcpNewSessionResult, type Effort } from './types.ts'

export interface AgyModelListing {
  readonly id: string
  readonly name: string
}

export interface AcpModelSelection {
  readonly modelId: string
  readonly effort?: Effort
  readonly modelName?: string
}

/** Keep only families present in the refreshed directory, in AGY's order. */
export function listAgyModelFamilies(
  rows: readonly AgyModelListing[],
  targets: ReadonlyMap<string, AcpModelSelection>,
): readonly AgyModelListing[] {
  const families = new Map<string, AgyModelListing>()
  for (const row of rows) {
    const target = targets.get(row.id)
    if (!target || families.has(target.modelId)) continue
    families.set(target.modelId, {
      id: target.modelId,
      name: target.modelName ?? (target.effort === undefined ? row.name : target.modelId),
    })
  }
  return [...families.values()]
}

const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/
const CONTROL_CHAR = /[\x00-\x1f\x7f-\x9f]/

/** An absent or invalid payload is not an authoritative empty directory. */
export function readAcpModelListings(value: unknown): readonly AgyModelListing[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const rows: AgyModelListing[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined
    const { modelId, name } = item as Record<string, unknown>
    if (typeof modelId !== 'string' || !MODEL_ID.test(modelId) || seen.has(modelId)) {
      return undefined
    }
    if (name !== undefined && (typeof name !== 'string' || CONTROL_CHAR.test(name))) {
      return undefined
    }
    seen.add(modelId)
    rows.push({ id: modelId, name: typeof name === 'string' && name.trim() ? name : modelId })
  }
  return rows
}

/** AGY 1.5.12 emits id<TAB>display name. Reject unrecognized output as a whole. */
export function parseAgyModelsOutput(stdout: string): readonly AgyModelListing[] | undefined {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== '')
  // The CLI format has no verified empty-list marker. Blank stdout is ambiguous.
  if (lines.length === 0) return undefined
  const raw: { modelId: string; name: string }[] = []
  for (const line of lines) {
    const fields = line.split('\t')
    if (fields.length !== 2) return undefined
    raw.push({ modelId: fields[0], name: fields[1] })
  }
  return readAcpModelListings(raw)
}

/** Directory for command candidates only, separate from Pi's bootstrap models. */
export class AgyModelDirectory {
  private latest: readonly AgyModelListing[] | undefined

  get snapshot(): readonly AgyModelListing[] | undefined {
    return this.latest
  }

  /** undefined means refresh failed/unavailable; [] means ACP explicitly listed no models. */
  replace(listings: readonly AgyModelListing[] | undefined): boolean {
    if (listings === undefined) return false
    this.latest = Object.freeze(listings.map(({ id, name }) => Object.freeze({ id, name })))
    return true
  }
}

/**
 * Build targets from the active ACP session's catalog, not from CLI names or
 * arbitrary suffixes. For variants, the family must be an ACP model option and
 * the full ID must also be advertised by that session. Before applying effort,
 * callers must still confirm the target family's current thought_level options.
 */
export function buildAcpModelSelections(
  evidence: Pick<AcpNewSessionResult, 'models' | 'configOptions'>,
): ReadonlyMap<string, AcpModelSelection> {
  const available = readAcpModelListings(evidence.models?.availableModels)
  const families = evidence.configOptions?.find((option) =>
    option.id === 'model' || option.category === 'model',
  )?.options
  const targets = new Map<string, AcpModelSelection>()
  if (!available || !families) return targets
  const offered = new Set(available.map(({ id }) => id))
  const label = (name: string | undefined) =>
    typeof name === 'string' && name.trim() && !CONTROL_CHAR.test(name) ? { modelName: name } : {}
  for (const { value: modelId, name } of families) {
    if (offered.has(modelId)) targets.set(modelId, { modelId, ...label(name) })
  }
  for (const { value: modelId, name } of families) {
    for (const effort of EFFORTS) {
      const id = `${modelId}-${effort}`
      if (offered.has(id) && !targets.has(id)) targets.set(id, { modelId, effort, ...label(name) })
    }
  }
  return targets
}
