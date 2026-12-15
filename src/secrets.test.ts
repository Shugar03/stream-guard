// The shapes stream-guard promises to recognize, and the text it must leave alone.
import { assert, test } from 'orca/testing'

import { MIN_DICTIONARY_LENGTH, containsSecret, describePatterns, redact, resolveHits } from './secrets'

test('redacts an AWS access key id and names its kind', () => {
  const result = redact('export AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE')
  assert.equal(result.text, 'export AWS_ACCESS_KEY_ID=[REDACTED:aws-access-key-id]')
  assert.deepEqual(result.hits, [{ kind: 'aws-access-key-id', start: 25, end: 45 }])
})

test('redacts classic GitHub tokens of every prefix', () => {
  for (const prefix of ['ghp', 'gho', 'ghu', 'ghs', 'ghr']) {
    const token = `${prefix}_${'A1b2C3d4E5f6G7h8I9j0'}`
    const result = redact(`token ${token}`)
    assert.equal(result.text, 'token [REDACTED:github-token]', prefix)
    assert.equal(result.hits[0]?.kind, 'github-token')
  }
})

test('redacts a fine-grained GitHub token', () => {
  const token = 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG'
  assert.equal(redact(token).text, '[REDACTED:github-token]')
})

test('redacts an sk- API key', () => {
  const key = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456'
  assert.equal(redact(`OPENAI_API_KEY=${key}`).text, 'OPENAI_API_KEY=[REDACTED:openai-key]')
})

test('redacts a JSON Web Token', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk'
  assert.equal(redact(`Authorization: ${jwt}`).text, 'Authorization: [REDACTED:jwt]')
})

test('redacts a whole PEM private key block, footer included', () => {
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEA1234567890',
    '-----END RSA PRIVATE KEY-----'
  ].join('\n')
  const result = redact(`key:\n${pem}\ndone`)
  assert.equal(result.text, 'key:\n[REDACTED:private-key]\ndone')
  assert.equal(result.hits.length, 1)
})

test('redacts a PEM header even when its footer is missing', () => {
  assert.equal(
    redact('-----BEGIN OPENSSH PRIVATE KEY-----').text,
    '[REDACTED:private-key]'
  )
})

test('redacts only the password inside a connection string', () => {
  const result = redact('DATABASE_URL=postgres://app:hunter2pass@db.internal:5432/app')
  assert.equal(
    result.text,
    'DATABASE_URL=postgres://app:[REDACTED:connection-string]@db.internal:5432/app'
  )
  assert.equal(result.hits[0]?.kind, 'connection-string')
})

test('redacts only the token after Bearer', () => {
  assert.equal(
    redact('Authorization: Bearer abcdefghijklmnop.qrstuvwx').text,
    'Authorization: Bearer [REDACTED:bearer-token]'
  )
})

test('redacts literal values from the dictionary on word boundaries', () => {
  const dictionary = ['s3cret-value-123']
  assert.equal(
    redact('TOKEN=s3cret-value-123 rest', dictionary).text,
    'TOKEN=[REDACTED:dictionary] rest'
  )
  assert.equal(
    redact('TOKEN="s3cret-value-123"', dictionary).text,
    'TOKEN="[REDACTED:dictionary]"'
  )
})

test('does not redact a dictionary value inside a longer word', () => {
  const dictionary = ['s3cret-value-123']
  const text = 'xs3cret-value-123 and s3cret-value-123x'
  assert.deepEqual(redact(text, dictionary), { text, hits: [] })
})

test('leaves ordinary text alone: no false positives', () => {
  const text = [
    'Adequate passwords are long and unique.',
    'git remote -v',
    'printenv is a command',
    'task is still running',
    'Bearer bonds are a financial instrument',
    'AKIA is a prefix, not a key',
    'the environment matters'
  ].join('\n')
  assert.deepEqual(redact(text, ['password', 'environmental']), { text, hits: [] })
  assert.equal(containsSecret(text), false)
})

test('keeps hits ordered, non-overlapping and in original coordinates', () => {
  const text = 'AKIAIOSFODNN7EXAMPLE then sk-proj-abcdefghijklmnopqrstuvwxyz123456'
  const result = redact(text)
  assert.deepEqual(
    result.hits.map((hit) => hit.kind),
    ['aws-access-key-id', 'openai-key']
  )
  assert.equal(result.hits[0]?.start, 0)
  assert.ok((result.hits[0]?.end ?? 0) < (result.hits[1]?.start ?? 0))
})

test('is deterministic and leaves no state between calls', () => {
  const text = 'AKIAIOSFODNN7EXAMPLE'
  assert.deepEqual(redact(text), redact(text))
  assert.deepEqual(redact(text), redact(text))
})

test('describes each kind once, in pattern order', () => {
  const kinds = describePatterns().map((pattern) => pattern.kind)
  assert.equal(new Set(kinds).size, kinds.length)
  assert.equal(kinds[0], 'aws-access-key-id')
})

test('resolveHits keeps the widest hit when two start together', () => {
  const kept = resolveHits([
    { kind: 'dictionary', start: 2, end: 12 },
    { kind: 'jwt', start: 2, end: 20 },
    { kind: 'openai-key', start: 12, end: 24 }
  ])
  assert.deepEqual(kept, [{ kind: 'jwt', start: 2, end: 20 }])
})

test('the shortest dictionary value is still useful, placeholders are not', () => {
  assert.equal(MIN_DICTIONARY_LENGTH, 8)
  assert.equal(containsSecret('x'.repeat(MIN_DICTIONARY_LENGTH), ['x'.repeat(MIN_DICTIONARY_LENGTH)]), true)
})
