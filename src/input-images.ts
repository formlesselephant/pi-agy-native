/**
 * Local image path extraction for user prompts sent to vision-capable models.
 * @module pi-agy-native/input-images
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ImageContent } from '@earendil-works/pi-ai'

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i
const TRAILING_PUNCT_RE = /[,.;:!?。，、)）\]}]+$/
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_INPUT_IMAGES = 8

function detectImageMime(bytes: Buffer): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6) {
    const head = bytes.subarray(0, 6).toString('ascii')
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return undefined
}

function scanQuoted(
  text: string,
  start: number,
  quote: '"' | "'",
): { value: string; nextIndex: number } {
  let out = ''
  let i = start
  while (i < text.length) {
    const ch = text[i] as string
    if (ch === quote) return { value: out, nextIndex: i + 1 }
    if (
      quote === '"' &&
      ch === '\\' &&
      i + 1 < text.length &&
      (text[i + 1] === '"' || text[i + 1] === '\\')
    ) {
      out += text[i + 1]
      i += 2
      continue
    }
    out += ch
    i++
  }
  return { value: out, nextIndex: i }
}

function scanTokens(text: string): { token: string; quoted: boolean }[] {
  const tokens: { token: string; quoted: boolean }[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i] as string)) i++
    if (i >= text.length) break
    if (text[i] === '@') i++
    if (i >= text.length) break
    const ch = text[i] as string
    if (ch === '"' || ch === "'") {
      const { value, nextIndex } = scanQuoted(text, i + 1, ch)
      if (value.length > 0) tokens.push({ token: value, quoted: true })
      i = nextIndex
      continue
    }
    let out = ''
    while (i < text.length && !/\s/.test(text[i] as string)) {
      const c = text[i] as string
      if (c === '\\' && i + 1 < text.length) {
        out += text[i + 1]
        i += 2
        continue
      }
      out += c
      i++
    }
    if (out.length > 0) tokens.push({ token: out, quoted: false })
  }
  return tokens
}

function normalizeCandidate(raw: string, cwd: string): string | undefined {
  if (raw.length === 0) return undefined
  if (/^https?:\/\//i.test(raw)) return undefined
  let candidate = raw
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate)
    } catch {
      return undefined
    }
  }
  if (!IMAGE_EXT_RE.test(candidate)) return undefined
  if (candidate === '~' || candidate.startsWith('~/')) {
    candidate = resolve(homedir(), candidate.slice(2))
  }
  return isAbsolute(candidate) ? candidate : resolve(cwd, candidate)
}

function candidatePathsForToken(
  token: string,
  quoted: boolean,
  cwd: string,
): string[] {
  const candidates: string[] = []
  const direct = normalizeCandidate(token, cwd)
  if (direct !== undefined) candidates.push(direct)
  if (!quoted) {
    const trimmed = token
      .replace(/^[("'\[{]+/, '')
      .replace(TRAILING_PUNCT_RE, '')
    if (trimmed !== token) {
      const stripped = normalizeCandidate(trimmed, cwd)
      if (stripped !== undefined && stripped !== direct) {
        candidates.push(stripped)
      }
    }
  }
  return candidates
}

export function collectInputImages(
  text: string,
  existing: readonly ImageContent[] | undefined,
  cwd: string,
): ImageContent[] {
  const base = [...(existing ?? [])]
  if (text.length === 0) return base
  const seenPaths = new Set<string>()
  const seenData = new Set<string>(base.map((img) => img.data))

  for (const { token, quoted } of scanTokens(text)) {
    if (base.length >= MAX_INPUT_IMAGES) break
    for (const fullPath of candidatePathsForToken(token, quoted, cwd)) {
      if (seenPaths.has(fullPath)) continue
      seenPaths.add(fullPath)
      try {
        const stat = statSync(fullPath)
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_IMAGE_BYTES) {
          continue
        }
        const bytes = readFileSync(fullPath)
        const mimeType = detectImageMime(bytes)
        if (mimeType === undefined) continue
        const data = bytes.toString('base64')
        if (!seenData.has(data)) {
          seenData.add(data)
          base.push({ type: 'image', data, mimeType })
        }
        break
      } catch {
        // Non-existent or unreadable paths stay plain text.
      }
    }
  }

  return base
}
