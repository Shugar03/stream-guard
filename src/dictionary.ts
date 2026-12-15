// Reads the literal values stream-guard treats as secrets, from the `.env` files of every local
// workspace. Disk I/O lives here only: hooks call the redactor with the in-memory list.
//
// Never log what this returns. The panel only ever sees a count.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { MIN_DICTIONARY_LENGTH, isPlaceholderValue } from './secrets'

export type DictionaryEntry = {
  /** Variable name, for tests and diagnostics. Never the value. */
  key: string
  /** File the value came from, relative to the workspace root. */
  file: string
  /** Length only; callers that must never see the value use `values` consciously. */
  length: number
}

export type Dictionary = {
  /** Literal values, longest first so a longer secret wins over one of its own prefixes. */
  values: string[]
  /** Absolute files the dictionary was read from. */
  files: string[]
  /** One entry per accepted value, without the value itself. */
  entries: DictionaryEntry[]
}

export const EMPTY_DICTIONARY: Dictionary = { values: [], files: [], entries: [] }

/** Splits the setting's comma-separated list into safe, relative file names. */
export function parseDictionaryFiles(raw: string | undefined): string[] {
  if (typeof raw !== 'string') return []
  const names = raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
  const safe: string[] = []
  for (const name of names) {
    if (name.startsWith('/') || name.startsWith('~')) continue
    if (name.split(/[\\/]/).includes('..')) continue
    if (!safe.includes(name)) safe.push(name)
  }
  return safe
}

/** The values in one `.env` body that are long enough and not obvious placeholders. */
export function parseEnvText(text: string): { key: string; value: string }[] {
  const found: { key: string; value: string }[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const withoutExport = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const equals = withoutExport.indexOf('=')
    if (equals <= 0) continue
    const key = withoutExport.slice(0, equals).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    const value = unquote(withoutExport.slice(equals + 1).trim())
    if (value.length < MIN_DICTIONARY_LENGTH) continue
    if (isPlaceholderValue(value)) continue
    found.push({ key, value })
  }
  return found
}

function unquote(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0]
    const last = raw[raw.length - 1]
    if ((first === '"' || first === "'" || first === '`') && first === last) {
      return raw.slice(1, -1)
    }
  }
  // An unquoted value ends at an inline comment.
  const comment = raw.search(/\s#/)
  return comment >= 0 ? raw.slice(0, comment).trim() : raw
}

/**
 * Reads `files` from `roots` (workspace paths on this machine). Missing files and unreadable
 * workspaces are skipped silently: a missing .env is the normal case.
 */
export function readDictionary(roots: readonly string[], files: readonly string[]): Dictionary {
  const byValue = new Map<string, DictionaryEntry>()
  const scanned: string[] = []
  for (const root of roots) {
    for (const file of files) {
      const path = join(root, file)
      let text: string
      try {
        text = readFileSync(path, 'utf8')
      } catch {
        continue
      }
      if (!scanned.includes(path)) scanned.push(path)
      for (const entry of parseEnvText(text)) {
        if (byValue.has(entry.value)) continue
        byValue.set(entry.value, { key: entry.key, file, length: entry.value.length })
      }
    }
  }
  const values = [...byValue.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b))
  return { values, files: scanned, entries: values.map((value) => byValue.get(value)!) }
}
