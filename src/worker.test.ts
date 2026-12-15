// The worker end to end on a mock Orca: hooks, the watcher, the panic, and the restore.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assert, mockHost, mountWorker, test } from 'orca/testing'

import type { GuardStatus } from './protocol'
import * as main from './worker'

const LOCKED = '🔒 bloqueado'

const workspaceRow = (path = '/work/app', name = 'app') => ({
  id: 'ws-1',
  kind: 'worktree' as const,
  name,
  project: 'app',
  projectId: 'project-1',
  path,
  branch: 'main',
  hostId: 'local'
})

const context = {
  workspaceId: 'ws-1',
  branch: 'main',
  displayName: 'app',
  terminals: [{ id: 'term-1', title: 'zsh' }]
}

test('starts apagado, paints the status bar, and stores nothing scary', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const status = await worker.request('guard.status')
  assert.equal(status.state, 'off')
  assert.equal(status.enabled, false)
  assert.deepEqual(host.callsOf('statusBar.update')[0], {
    id: 'onair',
    text: '○ apagado',
    tone: 'neutral',
    tooltip: 'Stream Guard: apagado — el atajo lo pone EN VIVO'
  })
  assert.equal(worker.refusals.length, 0)
  await worker.deactivate()
})

test('rewrites terminal text and counts the redaction without logging the value', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const decision = await worker.hooks.fire('terminal.send', {
    terminalId: 'term-1',
    text: 'export AWS_KEY=AKIAIOSFODNN7EXAMPLE',
    enter: true,
    inputKind: 'driving'
  })
  assert.equal(decision.kind, 'continue')
  if (decision.kind !== 'continue') throw new Error('expected a rewrite')
  assert.equal(decision.event.text, 'export AWS_KEY=[REDACTED:aws-access-key-id]')
  assert.equal(decision.event.enter, true)

  const status = await worker.request('guard.status')
  assert.equal(status.redactions, 1)
  assert.deepEqual(status.recent[0]?.kinds, ['aws-access-key-id'])
  assert.equal(JSON.stringify(worker.posts).includes('AKIAIOSFODNN7EXAMPLE'), false)
  assert.equal(JSON.stringify(worker.logs).includes('AKIAIOSFODNN7EXAMPLE'), false)
  await worker.deactivate()
})

test('redacts an agent prompt with a literal from a real .env', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stream-guard-worker-'))
  const value = 'synthetic-token-9f8e7d6c'
  writeFileSync(join(root, '.env'), `API_TOKEN=${value}\n`)
  try {
    const host = mockHost({ settings: { dictionaryFiles: '.env' } })
    host.respond('workspace.list', {
      workspaces: [workspaceRow(root)],
      truncated: false
    })
    const worker = await mountWorker(main, { host })
    await worker.request('guard.toggle', { enabled: true })
    const status = await worker.request('guard.status')
    assert.equal(status.dictionarySize, 1)
    assert.equal(JSON.stringify(status).includes(value), false)

    const decision = await worker.hooks.fire('agent.prompt.before', {
      agent: 'claude',
      terminalId: 'term-1',
      prompt: `deploy with ${value}`,
      inputKind: 'driving'
    })
    assert.equal(decision.kind, 'continue')
    if (decision.kind !== 'continue') throw new Error('expected a rewrite')
    assert.equal(decision.event.prompt, 'deploy with [REDACTED:dictionary]')
    assert.equal(JSON.stringify(worker.posts).includes(value), false)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('refuses a tool that would read .env only while EN VIVO is on', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })

  const off = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    tool: 'Bash',
    input: { command: 'cat .env' }
  })
  assert.equal(off.kind, 'continue')

  await worker.request('guard.toggle', { enabled: true })
  const on = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    tool: 'Bash',
    input: { command: 'cat .env' }
  })
  assert.deepEqual(on, {
    kind: 'deny',
    reason: 'stream-guard: EN VIVO — comando bloqueado por posible secreto'
  })

  const safe = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-1',
    tool: 'Read',
    input: { file_path: 'src/worker.ts' }
  })
  assert.equal(safe.kind, 'continue')
  await worker.deactivate()
})

test('the watcher panics on a leak, locks the workspace, and restores on apagar', async () => {
  const host = mockHost()
  host.respond('workspace.list', { workspaces: [workspaceRow()], truncated: false })
  host.respond('workspace.readContext', context)
  host.respond('terminal.read', {
    lines: ['$ export KEY=AKIAIOSFODNN7EXAMPLE', 'ok'],
    truncated: false
  })
  host.respond('project.list', {
    projects: [
      { id: 'project-1', name: 'app', kind: 'git', hostId: 'local', path: '/work/app', hidden: false }
    ],
    truncated: false
  })
  host.respond('workspace.rename', { name: LOCKED })

  const worker = await mountWorker(main, { host })
  await worker.request('guard.toggle', { enabled: true })
  const scan = await worker.request('guard.scan')
  assert.deepEqual(scan, { terminals: 1, hits: 1 })

  const afterPanic: GuardStatus = await worker.request('guard.status')
  assert.equal(afterPanic.state, 'leak')
  assert.equal(afterPanic.incidents, 1)
  assert.deepEqual(afterPanic.locked, [{ workspaceId: 'ws-1', original: 'app' }])
  assert.deepEqual(afterPanic.hidden, [{ projectId: 'project-1', hostId: 'local' }])
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.deepEqual(host.callsOf('workspace.rename'), [{ workspaceId: 'ws-1', name: LOCKED }])
  assert.deepEqual(host.callsOf('project.setHidden'), [
    { projectId: 'project-1', hostId: 'local', hidden: true }
  ])
  const storedAfterPanic = host.data().storage.state as Record<string, unknown>
  assert.equal(JSON.stringify(storedAfterPanic).includes('AKIAIOSFODNN7EXAMPLE'), false)

  // The person has not touched the project or the name: apagar restores both.
  host.respond('workspace.list', { workspaces: [workspaceRow('/work/app', LOCKED)], truncated: false })
  host.respond('project.list', {
    projects: [
      { id: 'project-1', name: 'app', kind: 'git', hostId: 'local', path: '/work/app', hidden: true }
    ],
    truncated: false
  })
  const off = await worker.request('guard.toggle', { enabled: false })
  assert.equal(off.state, 'off')
  assert.deepEqual(host.callsOf('workspace.rename').at(-1), { workspaceId: 'ws-1', name: 'app' })
  assert.deepEqual(host.callsOf('project.setHidden').at(-1), {
    projectId: 'project-1',
    hostId: 'local',
    hidden: false
  })
  assert.deepEqual(off.locked, [])
  assert.deepEqual(off.hidden, [])
  await worker.deactivate()
})

test('a worker restart re-applies the lock while the name is still the guarded one', async () => {
  const host = mockHost({
    storage: {
      state: {
        enabled: true,
        counters: { redactions: 3, incidents: 1 },
        snapshot: { renames: [{ workspaceId: 'ws-1', original: 'app' }], hidden: [] },
        incidents: []
      }
    }
  })
  host.respond('workspace.list', { workspaces: [workspaceRow()], truncated: false })
  const worker = await mountWorker(main, { host })
  const status = await worker.request('guard.status')
  assert.equal(status.state, 'live')
  assert.equal(status.redactionsTotal, 3)
  assert.deepEqual(host.callsOf('workspace.rename'), [{ workspaceId: 'ws-1', name: LOCKED }])
  await worker.deactivate()
})

test('the self-test proves detection without touching the workspace when asked', async () => {
  const host = mockHost()
  host.respond('workspace.readContext', context)
  host.respond('workspace.list', { workspaces: [workspaceRow()], truncated: false })
  const worker = await mountWorker(main, { host })
  await worker.request('guard.toggle', { enabled: true })
  const result = await worker.request('guard.selftest', {
    line: 'export GITHUB_TOKEN=ghp_A1b2C3d4E5f6G7h8I9j0',
    apply: false
  })
  assert.equal(result.redacted, 'export GITHUB_TOKEN=[REDACTED:github-token]')
  assert.equal(result.incident?.source, 'self-test')
  assert.equal(host.callsOf('workspace.rename').length, 0)
  assert.equal(host.callsOf('project.setHidden').length, 0)
  await worker.deactivate()
})
