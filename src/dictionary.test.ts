// The dictionary reads synthetic .env files, keeps values out of logs, and skips what would only
// make noise. The values never leave this file except inside `Dictionary.values`.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assert, test } from 'orca/testing'

import { parseDictionaryFiles, parseEnvText, readDictionary } from './dictionary'

test('reads a synthetic .env and .env.local, longest value first', () => {
  const root = mkdtempSync(join(tmpdir(), 'stream-guard-dict-'))
  try {
    writeFileSync(
      join(root, '.env'),
      [
        '# a real file, the way a person writes one',
        'API_TOKEN=abc12345xyz',
        'export QUOTED="quoted secret 999"',
        'SHORT=abc',
        'EMPTY=',
        'PLACEHOLDER=changeme'
      ].join('\n')
    )
    writeFileSync(join(root, '.env.local'), 'API_TOKEN=abc12345xyz\nOTHER=othersecret42\n')

    const dictionary = readDictionary([root], ['.env', '.env.local'])
    assert.deepEqual(dictionary.values, ['quoted secret 999', 'othersecret42', 'abc12345xyz'])
    assert.equal(dictionary.files.length, 2)
    assert.deepEqual(dictionary.entries.map((entry) => entry.key), ['QUOTED', 'OTHER', 'API_TOKEN'])
    // The value is never in the entry metadata, only its length.
    assert.equal(dictionary.entries[0]?.length, 17)
    assert.equal(JSON.stringify(dictionary.entries).includes('quoted secret 999'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a missing file or workspace is skipped, not an error', () => {
  assert.deepEqual(readDictionary(['/definitely/not/here'], ['.env']), {
    values: [],
    files: [],
    entries: []
  })
})

test('parseEnvText handles export, quotes, comments and placeholders', () => {
  const parsed = parseEnvText(
    [
      'export TOKEN=abcdefghij',
      'QUOTED="hello world 42"',
      "SINGLE='single quoted 42'",
      'INLINE=value-secret-42 # trailing comment',
      'HASH="hash # inside 42"',
      'NOPE',
      '1BAD=x',
      'MISSING=undefined',
      'SHORT=short'
    ].join('\n')
  )
  assert.deepEqual(
    parsed.map((entry) => [entry.key, entry.value]),
    [
      ['TOKEN', 'abcdefghij'],
      ['QUOTED', 'hello world 42'],
      ['SINGLE', 'single quoted 42'],
      ['INLINE', 'value-secret-42'],
      ['HASH', 'hash # inside 42']
    ]
  )
  assert.equal(parsed.some((entry) => entry.value === 'undefined'), false)
  assert.equal(parsed.some((entry) => entry.value === 'short'), false)
})

test('parseDictionaryFiles drops absolute paths, parent walks and duplicates', () => {
  assert.deepEqual(
    parseDictionaryFiles(' .env, .env.local, .env, ../secrets/.env, /etc/passwd, sub/.env.prod '),
    ['.env', '.env.local', 'sub/.env.prod']
  )
  assert.deepEqual(parseDictionaryFiles(undefined), [])
})
