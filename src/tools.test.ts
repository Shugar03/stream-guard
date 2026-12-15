// What an agent tool call would touch, without running anything.
import { assert, test } from 'orca/testing'

import { inspectToolCall } from './tools'

test('refuses a file tool that reads a .env', () => {
  assert.deepEqual(inspectToolCall('read', { path: '/work/app/.env.local' }), {
    reason: 'read .env',
    via: 'path'
  })
  assert.deepEqual(inspectToolCall('Read', { file_path: '.env' }), { reason: 'read .env', via: 'path' })
})

test('refuses nested inputs that name a private key or credential file', () => {
  for (const path of [
    '/Users/me/.ssh/id_ed25519',
    '/Users/me/.aws/credentials',
    '/Users/me/.npmrc',
    '/Users/me/.docker/config.json',
    'secrets.yaml'
  ]) {
    assert.equal(inspectToolCall('grep', { pattern: 'x', paths: [path] }).reason !== null, true, path)
  }
})

test('refuses the shell commands that print secrets', () => {
  const commands = [
    'cat .env',
    'printenv',
    'env',
    'aws configure',
    'security find-generic-password -s x',
    'gh auth token',
    'git remote -v',
    'source .env.production'
  ]
  for (const command of commands) {
    const verdict = inspectToolCall('bash', { command })
    assert.ok(verdict.reason, command)
    assert.ok(verdict.via, command)
  }
})

test('leaves ordinary reads, commands and non-reading tools alone', () => {
  assert.deepEqual(inspectToolCall('read', { path: 'src/worker.ts' }), { reason: null, via: null })
  assert.deepEqual(inspectToolCall('bash', { command: 'pnpm test' }), { reason: null, via: null })
  assert.deepEqual(inspectToolCall('bash', { command: 'git status' }), { reason: null, via: null })
  assert.deepEqual(inspectToolCall('bash', { command: 'grep -r printenv src' }), {
    reason: null,
    via: null
  })
  // Searching for the word `env` in a source tree is not reading the environment.
  assert.deepEqual(inspectToolCall('grep', { pattern: '\\benv\\b', path: 'src' }), {
    reason: null,
    via: null
  })
  assert.deepEqual(inspectToolCall('todo_write', { todos: [{ content: 'cat .env' }] }), {
    reason: null,
    via: null
  })
})

test('walks arrays and objects for the strings that matter', () => {
  const verdict = inspectToolCall('edit', {
    edits: [{ file: 'docs/readme.md', text: 'see .env.local' }]
  })
  assert.deepEqual(verdict, { reason: 'read .env', via: 'path' })
})
