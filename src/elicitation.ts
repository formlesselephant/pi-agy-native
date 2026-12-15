/**
 * ACP `elicitation/create` handler bridging AGY's `ask_question` prompts to
 * `@juicesharp/rpiv-ask-user-question` when installed, with graceful fallback to
 * Pi's built-in `select` / `input` prompts.
 * @module pi-agy-native/elicitation
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import type {
  AcpElicitationRequest,
  AcpElicitationResult,
  ElicitationPropertySchema,
  ToolCallRecord,
} from './types.ts'

export interface ParsedChoice {
  constValue: string
  title: string
}

export interface ParsedElicitationField {
  key: string
  otherKey?: string
  question: string
  header: string
  multiSelect: boolean
  choices: ParsedChoice[]
  required: boolean
}

interface RpivOption {
  label: string
  description: string
}

interface RpivQuestion {
  question: string
  header: string
  options: RpivOption[]
  multiSelect: boolean
}

interface RpivResult {
  answers: {
    questionIndex: number
    question: string
    kind: 'option' | 'custom' | 'multi'
    answer: string | null
    selected?: string[]
    notes?: string
  }[]
  cancelled: boolean
  globalNote?: string
}

function truncateLabel(text: string, maxLen: number): string {
  const clean = text.replace(/[\r\n]+/g, ' ').trim()
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

function defaultRpivRoot(userHome: string = homedir()): string {
  return join(
    userHome,
    '.pi',
    'agent',
    'npm',
    'node_modules',
    '@juicesharp',
    'rpiv-ask-user-question',
  )
}

/**
 * Extract structured questions from an ACP `elicitation/create` schema,
 * pairing `qN` + `qN_other` properties emitted by `agy`'s `ask_question`.
 */
export function parseElicitationFields(
  request: AcpElicitationRequest,
  toolCall?: ToolCallRecord,
  rawArgs?: Record<string, unknown>,
): ParsedElicitationField[] {
  const props = request.requestedSchema?.properties
  if (!props || typeof props !== 'object') return []
  const requiredSet = new Set(request.requestedSchema?.required ?? [])
  const keys = Object.keys(props)
  const consumedOtherKeys = new Set<string>()
  const rawQuestions = Array.isArray(rawArgs?.questions)
    ? (rawArgs.questions as { is_multi_select?: boolean; question?: string }[])
    : []

  const fields: ParsedElicitationField[] = []
  let qIndex = 0
  for (const key of keys) {
    if (consumedOtherKeys.has(key)) continue
    if (key.endsWith('_other') && props[key.slice(0, -6)] !== undefined) continue

    const schema = props[key] as ElicitationPropertySchema | undefined
    if (!schema) continue
    const otherCandidate = `${key}_other`
    const hasOther =
      props[otherCandidate] !== undefined &&
      props[otherCandidate]?.type === 'string'
    if (hasOther) consumedOtherKeys.add(otherCandidate)

    const choices: ParsedChoice[] = Array.isArray(schema.oneOf)
      ? schema.oneOf
          .filter((item) => typeof item?.const === 'string')
          .map((item) => ({
            constValue: item.const,
            title: String(item.title || item.const),
          }))
      : Array.isArray(schema.enum)
        ? schema.enum.map((val) => ({ constValue: String(val), title: String(val) }))
        : []

    const rawQ = rawQuestions[qIndex]
    const questionText =
      schema.title?.trim() ||
      rawQ?.question?.trim() ||
      schema.description?.trim() ||
      toolCall?.title ||
      key
    const header = truncateLabel(`Q${qIndex + 1}`, 16)
    fields.push({
      key,
      ...(hasOther ? { otherKey: otherCandidate } : {}),
      question: questionText,
      header,
      multiSelect: Boolean(rawQ?.is_multi_select || schema.type === 'array'),
      choices,
      required: requiredSet.has(key),
    })
    qIndex++
  }
  return fields
}

function canUseRpivDialog(fields: readonly ParsedElicitationField[]): boolean {
  if (fields.length === 0 || fields.length > 4) return false
  return fields.every(
    (field) => field.choices.length >= 2 && field.choices.length <= 4,
  )
}

function buildRpivQuestions(fields: readonly ParsedElicitationField[]): {
  questions: RpivQuestion[]
  labelToConstMaps: Map<string, string>[]
} {
  const reserved = new Set(['other', 'type something.', 'next'])
  const questions: RpivQuestion[] = []
  const labelToConstMaps: Map<string, string>[] = []

  for (const field of fields) {
    const labelMap = new Map<string, string>()
    const usedLabels = new Set<string>()
    const options: RpivOption[] = []

    for (const [idx, choice] of field.choices.entries()) {
      let label = truncateLabel(choice.title, 60) || `Option ${idx + 1}`
      if (reserved.has(label.toLowerCase())) label = `Choice: ${label}`.slice(0, 60)
      while (usedLabels.has(label)) {
        const suffix = ` (${idx + 1})`
        label = `${label.slice(0, 60 - suffix.length)}${suffix}`
      }
      usedLabels.add(label)
      labelMap.set(label, choice.constValue)
      options.push({
        label,
        description:
          choice.title.length > 60 ? choice.title : `Select option ${idx + 1}`,
      })
    }

    questions.push({
      question: field.question,
      header: field.header,
      options,
      multiSelect: field.multiSelect,
    })
    labelToConstMaps.push(labelMap)
  }

  return { questions, labelToConstMaps }
}

export function mapRpivResultToContent(
  fields: readonly ParsedElicitationField[],
  labelToConstMaps: readonly Map<string, string>[],
  result: RpivResult,
): Record<string, unknown> {
  const content: Record<string, unknown> = {}
  for (const ans of result.answers) {
    const field = fields[ans.questionIndex]
    const labelMap = labelToConstMaps[ans.questionIndex]
    if (!field || !labelMap) continue

    if (ans.kind === 'option' && ans.answer) {
      const constVal = labelMap.get(ans.answer)
      if (constVal !== undefined) content[field.key] = constVal
      if (ans.notes && field.otherKey && !content[field.otherKey]) {
        content[field.otherKey] = ans.notes
      }
      continue
    }

    if (ans.kind === 'custom' && ans.answer) {
      if (field.otherKey) {
        content[field.otherKey] = ans.answer
      } else {
        content[field.key] = ans.answer
      }
      continue
    }

    if (ans.kind === 'multi') {
      const consts = (ans.selected ?? [])
        .map((lbl) => labelMap.get(lbl))
        .filter((v): v is string => v !== undefined)
      if (consts.length > 0) {
        content[field.key] = consts.length === 1 ? consts[0] : consts.join(', ')
      }
      const extraParts = [ans.answer, ans.notes].filter(
        (s): s is string => typeof s === 'string' && s.trim().length > 0,
      )
      if (extraParts.length > 0 && field.otherKey) {
        content[field.otherKey] = extraParts.join(' | ')
      } else if (extraParts.length > 0 && consts.length === 0) {
        content[field.key] = extraParts.join(' | ')
      }
    }
  }
  return content
}

async function tryRunRpivDialog(
  ui: ExtensionUIContext,
  fields: readonly ParsedElicitationField[],
  rpivRoot: string,
  signal?: AbortSignal,
): Promise<AcpElicitationResult | undefined> {
  if (signal?.aborted) return { action: 'decline' }
  if (typeof ui.custom !== 'function') return undefined
  const askModPath = join(rpivRoot, 'ask-user-question.ts')
  const configModPath = join(rpivRoot, 'config.ts')
  const presModPath = join(rpivRoot, 'presentation.ts')
  if (
    !existsSync(askModPath) ||
    !existsSync(configModPath) ||
    !existsSync(presModPath)
  ) {
    return undefined
  }

  try {
    const [askMod, configMod, presMod] = await Promise.all([
      import(pathToFileURL(askModPath).href),
      import(pathToFileURL(configModPath).href),
      import(pathToFileURL(presModPath).href),
    ])
    const sessionLoad = await askMod.loadQuestionnaireSession()
    if (!sessionLoad?.ok) return undefined

    const { QuestionnaireSession } = sessionLoad.module
    const { questions, labelToConstMaps } = buildRpivQuestions(fields)
    const itemsByTab = questions.map((q) => askMod.buildItemsForQuestion(q))
    const cfg = configMod.loadConfig()
    const collapseKey = configMod.resolveCollapseKey(cfg)
    const notesKey = configMod.resolveNotesKey(cfg)

    let abortListener: (() => void) | undefined
    let result: RpivResult
    if (signal?.aborted) return { action: 'decline' }
    try {
      result = await ui.custom<RpivResult>(
        (tui, theme, keybindings, done) => {
          abortListener = () => done({ cancelled: true, answers: [] })
          signal?.addEventListener('abort', abortListener, { once: true })
          const session = new QuestionnaireSession({
            tui,
            theme,
            params: { questions },
            itemsByTab,
            done,
            keybindings,
            editInput: async () => undefined,
            collapseKey,
            notesKey,
            canReopenWhileHidden: false,
            rowBudget: presMod.rowBudgetForHost(tui.terminal, presMod.inlineRowBudget),
          })
          return session.component
        },
        { overlay: false },
      )
    } finally {
      if (abortListener && signal) {
        signal.removeEventListener('abort', abortListener)
      }
    }

    if (!result || result.cancelled) return { action: 'decline' }
    return {
      action: 'accept',
      content: mapRpivResultToContent(fields, labelToConstMaps, result),
    }
  } catch {
    return undefined
  }
}

async function runFallbackPrompts(
  ui: ExtensionUIContext,
  request: AcpElicitationRequest,
  fields: readonly ParsedElicitationField[],
  signal?: AbortSignal,
): Promise<AcpElicitationResult> {
  const dialogOpts = signal ? { signal } : undefined
  if (signal?.aborted) return { action: 'decline' }
  if (request.mode === 'url' && request.url) {
    try {
      const ok = await ui.confirm(
        'AGY URL Confirmation',
        `${request.message ?? 'Open or approve URL?'}\n${request.url}`,
        dialogOpts,
      )
      return !signal?.aborted && ok
        ? { action: 'accept', content: {} }
        : { action: 'decline' }
    } catch {
      return { action: 'decline' }
    }
  }

  const content: Record<string, unknown> = {}
  for (const field of fields) {
    if (signal?.aborted) return { action: 'decline' }
    if (field.choices.length > 0 && typeof ui.select === 'function') {
      const labels = field.choices.map((c, idx) => `${idx + 1}. ${c.title}`)
      const customLabel = field.otherKey ? 'Other (type custom answer...)' : undefined
      if (customLabel) labels.push(customLabel)
      let picked: string | undefined
      try {
        picked = await ui.select(field.question, labels, dialogOpts)
      } catch {
        return { action: 'decline' }
      }
      if (signal?.aborted || picked === undefined) return { action: 'decline' }
      if (customLabel && picked === customLabel) {
        let typed: string | undefined
        try {
          typed = await ui.input(field.question, undefined, dialogOpts)
        } catch {
          return { action: 'decline' }
        }
        if (signal?.aborted || typed === undefined) return { action: 'decline' }
        content[field.otherKey ?? field.key] = typed
      } else {
        const idx = labels.indexOf(picked)
        const choice = idx >= 0 ? field.choices[idx] : undefined
        if (choice) content[field.key] = choice.constValue
      }
      continue
    }

    if (typeof ui.input === 'function') {
      let typed: string | undefined
      try {
        typed = await ui.input(field.question, undefined, dialogOpts)
      } catch {
        return { action: 'decline' }
      }
      if (signal?.aborted || typed === undefined) return { action: 'decline' }
      content[field.key] = typed
    } else {
      return { action: 'decline' }
    }
  }
  return { action: 'accept', content }
}

/**
 * Prompt the user in Pi for an ACP `elicitation/create` request, preferring
 * `@juicesharp/rpiv-ask-user-question` when installed and schema-compatible.
 */
export async function promptElicitation(
  ui: ExtensionUIContext | undefined,
  request: AcpElicitationRequest,
  context?: {
    toolCall?: ToolCallRecord
    rawArgs?: Record<string, unknown>
    rpivRoot?: string
    signal?: AbortSignal
  },
): Promise<AcpElicitationResult> {
  if (!ui || context?.signal?.aborted) return { action: 'decline' }
  const fields = parseElicitationFields(
    request,
    context?.toolCall,
    context?.rawArgs,
  )
  if (canUseRpivDialog(fields)) {
    const viaRpiv = await tryRunRpivDialog(
      ui,
      fields,
      context?.rpivRoot ?? defaultRpivRoot(),
      context?.signal,
    )
    if (viaRpiv !== undefined) return viaRpiv
  }
  return await runFallbackPrompts(ui, request, fields, context?.signal)
}
