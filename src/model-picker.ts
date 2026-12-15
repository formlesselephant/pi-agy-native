import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { SelectList, truncateToWidth } from '@earendil-works/pi-tui'
import type { AcpModelSelection, AgyModelListing } from './model-directory.ts'

export function matchAgyModels(
  rows: readonly AgyModelListing[],
  targets: ReadonlyMap<string, AcpModelSelection>,
  query: string,
  allowPartial = true,
): readonly AgyModelListing[] {
  const needle = query.toLowerCase()
  const exact = rows.find(({ id }) => id.toLowerCase() === needle)
  if (exact) return [exact]
  const family = rows.filter(({ id }) => targets.get(id)?.modelId.toLowerCase() === needle)
  if (family.length || !allowPartial) return family
  return rows.filter(({ id, name }) =>
    id.toLowerCase().includes(needle) || name.toLowerCase().includes(needle),
  )
}

export async function pickAgyModel(
  ui: ExtensionContext['ui'],
  title: string,
  rows: readonly AgyModelListing[],
): Promise<string | undefined> {
  const labels = rows.map(({ name }) => name)
  if (new Set(labels).size === labels.length) {
    const picked = await ui.select(title, labels)
    return rows.find(({ name }) => name === picked)?.id
  }
  // The built-in string-returning dialog cannot distinguish duplicate names.
  if (typeof ui.custom !== 'function') return undefined
  return ui.custom<string | undefined>((_tui, theme, _keybindings, done) => {
    const list = new SelectList(rows.map(({ id, name }) => ({ value: id, label: name })), 10, {
      selectedPrefix: (text) => theme.fg('accent', text),
      selectedText: (text) => theme.fg('accent', text),
      description: (text) => theme.fg('dim', text),
      scrollInfo: (text) => theme.fg('dim', text),
      noMatch: (text) => theme.fg('dim', text),
    })
    list.onSelect = ({ value }) => done(value)
    list.onCancel = () => done(undefined)
    return {
      render: (width) => [truncateToWidth(theme.bold(title), width), ...list.render(width)],
      invalidate: () => list.invalidate(),
      handleInput: (data) => list.handleInput(data),
    }
  })
}
