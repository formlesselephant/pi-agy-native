/**
 * Runtime UI consistency patch for Pi's `/resume` session selector.
 *
 * Unifies session row colors across AGY and native Pi sessions (neutral text,
 * `syntaxVariable`-colored `[agy]` tag matching the footer `auto` badge, keeping
 * `error` strictly for delete confirmation) without touching Pi's installed files.
 * @module pi-agy-native/session-list-patch
 */

import {
  SessionSelectorComponent,
  type Theme,
} from '@earendil-works/pi-coding-agent'

const PATCH_KEY = Symbol.for('pi.agy.sessionList.uniformColors.v1')
const LIST_RENDER_KEY = Symbol.for('pi.agy.sessionList.uniformRender.v1')
const PI_THEME_KEY = Symbol.for('@earendil-works/pi-coding-agent:theme')

interface PatchState {
  getTheme: () => Theme | undefined
}

function resolveUnderlyingTheme(state?: PatchState): Theme | undefined {
  const g = globalThis as Record<symbol, Theme | undefined>
  return g[PI_THEME_KEY] ?? state?.getTheme()
}

function formatUniformRowText(
  origFg: (color: string, text: string) => string,
  text: string,
): string {
  if (text.startsWith('[agy]')) {
    return `${origFg('syntaxVariable', '[agy]')}${text.slice(5)}`
  }
  return text
}

function patchSessionListPrototype(
  listProto: Record<string | symbol, unknown>,
  stateKey: symbol,
): void {
  if (listProto[LIST_RENDER_KEY]) return
  const origRender = listProto.render
  if (typeof origRender !== 'function') return

  listProto[LIST_RENDER_KEY] = true
  listProto.render = function (this: unknown, width: number): string[] {
    const state = (globalThis as Record<symbol, PatchState | undefined>)[stateKey]
    const themeTarget = resolveUnderlyingTheme(state)
    if (!themeTarget || typeof themeTarget.fg !== 'function') {
      return origRender.call(this, width) as string[]
    }
    const targetObj = themeTarget as unknown as Record<string, unknown>
    const ownDescriptor = Object.getOwnPropertyDescriptor(targetObj, 'fg')
    const origFg = themeTarget.fg
    const boundFg = (color: string, text: string): string =>
      origFg.call(themeTarget, color as never, text)

    Object.defineProperty(targetObj, 'fg', {
      configurable: true,
      writable: true,
      enumerable: ownDescriptor?.enumerable ?? false,
      value: (color: string, text: string): string => {
        if (
          (color === 'warning' || (color === 'accent' && text !== '› ')) &&
          typeof text === 'string'
        ) {
          return formatUniformRowText(boundFg, text)
        }
        return origFg.call(themeTarget, color as never, text)
      },
    })
    try {
      return origRender.call(this, width) as string[]
    } finally {
      if (ownDescriptor) {
        Object.defineProperty(targetObj, 'fg', ownDescriptor)
      } else {
        delete targetObj.fg
      }
    }
  }
}

/** Idempotently install the uniform `/resume` session-list color patch. */
export function installUnifiedSessionListColors(
  getTheme: () => Theme | undefined,
): boolean {
  const g = globalThis as Record<symbol, PatchState | undefined>
  g[PATCH_KEY] = { getTheme }

  const selectorProto = (
    SessionSelectorComponent as unknown as {
      prototype?: Record<string | symbol, unknown>
    }
  )?.prototype
  if (!selectorProto) return false
  if (selectorProto[PATCH_KEY]) return true

  const origBuildBaseLayout = selectorProto.buildBaseLayout
  if (typeof origBuildBaseLayout !== 'function') return false

  selectorProto[PATCH_KEY] = true
  selectorProto.buildBaseLayout = function (
    this: { getSessionList?: () => unknown; sessionList?: unknown },
    content: unknown,
    options?: unknown,
  ): unknown {
    const list =
      (typeof this.getSessionList === 'function'
        ? this.getSessionList()
        : undefined) ??
      this.sessionList ??
      content
    if (list && typeof list === 'object') {
      const listProto = Object.getPrototypeOf(list) as Record<
        string | symbol,
        unknown
      > | null
      if (listProto) {
        patchSessionListPrototype(listProto, PATCH_KEY)
      }
    }
    return origBuildBaseLayout.call(this, content, options)
  }
  return true
}
