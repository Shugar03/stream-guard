// The secret engine: pure, synchronous and deterministic, so hooks can call it inside their 2 s
// budget and tests can pin every case. It knows nothing about Orca, disk or timers.
//
// Two sources of truth:
//   - PATTERNS: shapes that are a secret wherever they appear (AWS key ids, GitHub tokens, JWTs...).
//   - the dictionary: literal values read from .env files, matched on word boundaries.
//
// Every replacement is `[REDACTED:<kind>]`; the returned hits name the kind and the span in the
// ORIGINAL text, so a caller can log what it caught without ever logging the value.

export type SecretKind =
  | 'aws-access-key-id'
  | 'github-token'
  | 'openai-key'
  | 'jwt'
  | 'private-key'
  | 'connection-string'
  | 'bearer-token'
  | 'dictionary'

export type Hit = { kind: SecretKind; start: number; end: number }
export type Redaction = { text: string; hits: Hit[] }
export type SecretPattern = {
  kind: SecretKind
  label: string
  regex: RegExp
  /** 1-based capture group to replace instead of the whole match (keeps the visible part). */
  capture?: number
}

/** Values shorter than this never enter the dictionary: too many ordinary words would match. */
export const MIN_DICTIONARY_LENGTH = 8

/**
 * `capture` is what makes connection strings and Bearer headers pleasant: `postgres://user:` and
 * `Bearer ` stay readable while only the credential becomes `[REDACTED:...]`.
 */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: 'aws-access-key-id',
    label: 'AWS access key id (AKIA…)',
    regex: /AKIA[0-9A-Z]{16}/g
  },
  {
    kind: 'github-token',
    label: 'GitHub token (ghp_, gho_, ghu_, ghs_, ghr_)',
    regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g
  },
  {
    kind: 'github-token',
    label: 'GitHub fine-grained token (github_pat_)',
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g
  },
  {
    kind: 'openai-key',
    label: 'API key with the sk- shape',
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g
  },
  {
    kind: 'jwt',
    label: 'JSON Web Token (eyJ…)',
    regex: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g
  },
  {
    kind: 'private-key',
    label: 'PEM private key block',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
  },
  {
    // A key pasted without its footer still has to go: catch the header alone.
    kind: 'private-key',
    label: 'PEM private key header',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g
  },
  {
    kind: 'connection-string',
    label: 'Connection string with a password (scheme://user:password@host)',
    regex: /[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]+)@/gi,
    capture: 1
  },
  {
    kind: 'bearer-token',
    label: 'Authorization: Bearer token',
    regex: /\bBearer\s+([A-Za-z0-9\-._~+/]{12,}=*)/g,
    capture: 1
  }
]

const BOUNDARY = /[A-Za-z0-9_]/

/** Values a `.env` file carries as examples; redacting them only creates noise. */
const PLACEHOLDERS = new Set([
  'changeme',
  'change-me',
  'change_me',
  'example',
  'example123',
  'password',
  'passw0rd',
  'secret',
  'your-key-here',
  'your_key_here',
  'xxxxxxxx',
  'localhost',
  'development',
  'production',
  'staging',
  'undefined',
  'null',
  'none',
  'true',
  'false'
])

export function isPlaceholderValue(value: string): boolean {
  return PLACEHOLDERS.has(value.trim().toLowerCase())
}

function patternHits(text: string): Hit[] {
  const hits: Hit[] = []
  for (const pattern of SECRET_PATTERNS) {
    // A fresh RegExp per call: global regexes carry lastIndex between calls.
    const regex = new RegExp(pattern.regex.source, pattern.regex.flags)
    for (const match of text.matchAll(regex)) {
      const matchStart = match.index ?? 0
      if (pattern.capture === undefined) {
        hits.push({ kind: pattern.kind, start: matchStart, end: matchStart + match[0].length })
        continue
      }
      const captured = match[pattern.capture]
      if (captured === undefined || captured.length === 0) continue
      const offset = match[0].indexOf(captured)
      if (offset < 0) continue
      const start = matchStart + offset
      hits.push({ kind: pattern.kind, start, end: start + captured.length })
    }
  }
  return hits
}

function onWordBoundary(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1] : ''
  const after = end < text.length ? text[end] : ''
  return !(BOUNDARY.test(before) || BOUNDARY.test(after))
}

function dictionaryHits(text: string, dictionary: readonly string[]): Hit[] {
  const hits: Hit[] = []
  for (const value of dictionary) {
    if (value.length < MIN_DICTIONARY_LENGTH) continue
    let from = 0
    for (;;) {
      const at = text.indexOf(value, from)
      if (at < 0) break
      const end = at + value.length
      if (onWordBoundary(text, at, end)) hits.push({ kind: 'dictionary', start: at, end })
      from = at + 1
    }
  }
  return hits
}

/** Keeps the widest hit when two start at the same place, and drops anything that overlaps. */
export function resolveHits(hits: Hit[]): Hit[] {
  const ordered = [...hits].sort((a, b) => a.start - b.start || b.end - a.end)
  const kept: Hit[] = []
  let cursor = -1
  for (const hit of ordered) {
    if (hit.start < cursor) continue
    kept.push(hit)
    cursor = hit.end
  }
  return kept
}

/**
 * Replaces every secret in `text`. `dictionary` holds literal values from the person's .env files;
 * pass an empty list to run the shape patterns only.
 */
export function redact(text: string, dictionary: readonly string[] = []): Redaction {
  if (text.length === 0) return { text, hits: [] }
  const hits = resolveHits([...patternHits(text), ...dictionaryHits(text, dictionary)])
  if (hits.length === 0) return { text, hits: [] }

  let output = ''
  let cursor = 0
  for (const hit of hits) {
    output += text.slice(cursor, hit.start)
    output += `[REDACTED:${hit.kind}]`
    cursor = hit.end
  }
  output += text.slice(cursor)
  return { text: output, hits }
}

/** `true` when `redact` would change the text; a cheap pre-check for callers that only care. */
export function containsSecret(text: string, dictionary: readonly string[] = []): boolean {
  return redact(text, dictionary).hits.length > 0
}

/** One entry per distinct kind, in pattern order, for the panel's "patrones activos" list. */
export function describePatterns(): { kind: SecretKind; label: string }[] {
  const seen = new Map<SecretKind, string>()
  for (const pattern of SECRET_PATTERNS) {
    if (!seen.has(pattern.kind)) seen.set(pattern.kind, pattern.label)
    else seen.set(pattern.kind, seen.get(pattern.kind) ?? pattern.label)
  }
  return [...seen].map(([kind, label]) => ({ kind, label }))
}
