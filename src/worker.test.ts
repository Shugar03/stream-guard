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
  assert.deepEqual(afterPanic.hidden, [{ projectId: 'project-1', hostId: 'local', name: 'app' }])
  assert.equal(host.callsOf('notifications.show').length, 1)
  // Clean layout renames on EN VIVO first; the panic then locks the workspace on top.
  assert.deepEqual(host.callsOf('workspace.rename'), [
    { workspaceId: 'ws-1', name: '▶ stream' },
    { workspaceId: 'ws-1', name: LOCKED }
  ])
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

const cleanContext = {
  workspaceId: 'ws-1',
  branch: 'main',
  displayName: 'app',
  terminals: []
}

const cleanWorkspaces = (focusedName = 'app') => ({
  workspaces: [
    { ...workspaceRow('/work/app', focusedName), project: 'app', projectId: 'p1' },
    { id: 'ws-2', kind: 'worktree' as const, name: 'otro', project: 'otro', projectId: 'p2', path: '/work/otro', branch: 'main', hostId: 'local' },
    { id: 'ws-3', kind: 'worktree' as const, name: 'notas', project: 'notas', projectId: 'p3', path: '/work/notas', branch: 'main', hostId: 'local' }
  ],
  truncated: false
})

const cleanProjects = (hidden: string[] = []) => ({
  projects: [
    { id: 'p1', name: 'app', kind: 'git' as const, hostId: 'local', path: '/work/app', hidden: hidden.includes('p1') },
    { id: 'p2', name: 'otro', kind: 'git' as const, hostId: 'local', path: '/work/otro', hidden: hidden.includes('p2') },
    { id: 'p3', name: 'notas', kind: 'folder' as const, hostId: 'local', path: '/work/notas', hidden: hidden.includes('p3') }
  ],
  truncated: false
})

test('clean layout on EN VIVO hides every other project, renames the focused workspace, and apagar restores', async () => {
  const host = mockHost({
    settings: { cleanLayout: true, cleanLayoutName: '▶ stream', watcherEnabled: false }
  })
  host.respond('workspace.readContext', cleanContext)
  host.respond('workspace.list', cleanWorkspaces())
  host.respond('project.list', cleanProjects())
  host.respond('workspace.rename', { name: 'ok' })
  const worker = await mountWorker(main, { host })

  const on = await worker.request('guard.toggle', { enabled: true })
  assert.deepEqual(host.callsOf('project.setHidden'), [
    { projectId: 'p2', hostId: 'local', hidden: true },
    { projectId: 'p3', hostId: 'local', hidden: true }
  ])
  assert.deepEqual(host.callsOf('workspace.rename'), [{ workspaceId: 'ws-1', name: '▶ stream' }])
  assert.deepEqual(on.layout, {
    renames: [{ workspaceId: 'ws-1', original: 'app', applied: '▶ stream' }],
    hidden: [
      { projectId: 'p2', hostId: 'local', name: 'otro' },
      { projectId: 'p3', hostId: 'local', name: 'notas' }
    ]
  })
  assert.deepEqual(on.locked, [])
  assert.deepEqual(on.hidden, [])

  // A project hidden before EN VIVO stays untouched and out of the snapshot.
  host.respond('project.list', {
    projects: [
      ...cleanProjects(['p2', 'p3']).projects,
      { id: 'p4', name: 'ya-oculto', kind: 'git' as const, hostId: 'local', path: '/work/p4', hidden: true }
    ],
    truncated: false
  })
  host.respond('workspace.list', cleanWorkspaces('▶ stream'))
  const off = await worker.request('guard.toggle', { enabled: false })

  assert.equal(off.state, 'off')
  assert.deepEqual(host.callsOf('workspace.rename').at(-1), { workspaceId: 'ws-1', name: 'app' })
  assert.deepEqual(
    host.callsOf('project.setHidden').slice(-2),
    [
      { projectId: 'p2', hostId: 'local', hidden: false },
      { projectId: 'p3', hostId: 'local', hidden: false }
    ]
  )
  assert.deepEqual(off.layout, { renames: [], hidden: [] })
  assert.deepEqual(off.locked, [])
  assert.deepEqual(off.hidden, [])
  await worker.deactivate()
})

test('clean layout on a folder workspace without projectId hides all projects and apagar restores', async () => {
  const host = mockHost({
    settings: { cleanLayout: true, cleanLayoutName: '▶ stream', watcherEnabled: false }
  })
  host.respond('workspace.readContext', {
    ...cleanContext,
    displayName: 'Orqui home',
    workspaceId: 'ws-folder'
  })
  host.respond('workspace.list', {
    workspaces: [
      {
        id: 'ws-folder',
        kind: 'folder' as const,
        name: 'Orqui home',
        projectId: null,
        path: '/work/home',
        branch: null,
        hostId: 'local'
      },
      { id: 'ws-2', kind: 'worktree' as const, name: 'otro', project: 'otro', projectId: 'p2', path: '/work/otro', branch: 'main', hostId: 'local' }
    ],
    truncated: false
  })
  host.respond('project.list', cleanProjects(['p2']))
  host.respond('workspace.rename', { name: 'ok' })
  const worker = await mountWorker(main, { host })

  const on = await worker.request('guard.toggle', { enabled: true })
  assert.deepEqual(host.callsOf('project.setHidden'), [
    { projectId: 'p1', hostId: 'local', hidden: true },
    { projectId: 'p3', hostId: 'local', hidden: true }
  ])
  assert.deepEqual(host.callsOf('workspace.rename'), [{ workspaceId: 'ws-folder', name: '▶ stream' }])
  assert.deepEqual(on.layout, {
    renames: [{ workspaceId: 'ws-folder', original: 'Orqui home', applied: '▶ stream' }],
    hidden: [
      { projectId: 'p1', hostId: 'local', name: 'app' },
      { projectId: 'p3', hostId: 'local', name: 'notas' }
    ]
  })

  host.respond('workspace.list', {
    workspaces: [
      {
        id: 'ws-folder',
        kind: 'folder' as const,
        name: '▶ stream',
        projectId: null,
        path: '/work/home',
        branch: null,
        hostId: 'local'
      }
    ],
    truncated: false
  })
  host.respond('project.list', cleanProjects(['p1', 'p2', 'p3']))
  const off = await worker.request('guard.toggle', { enabled: false })
  assert.equal(off.state, 'off')
  assert.deepEqual(host.callsOf('workspace.rename').at(-1), { workspaceId: 'ws-folder', name: 'Orqui home' })
  assert.deepEqual(host.callsOf('project.setHidden').slice(-2), [
    { projectId: 'p1', hostId: 'local', hidden: false },
    { projectId: 'p3', hostId: 'local', hidden: false }
  ])
  assert.deepEqual(off.layout, { renames: [], hidden: [] })
  await worker.deactivate()
})

test('clean layout restore is conservative when the person renamed or showed something', async () => {
  const host = mockHost({
    settings: { cleanLayout: true, cleanLayoutName: '▶ stream', watcherEnabled: false }
  })
  host.respond('workspace.readContext', cleanContext)
  host.respond('workspace.list', cleanWorkspaces())
  host.respond('project.list', cleanProjects())
  host.respond('workspace.rename', { name: 'ok' })
  const worker = await mountWorker(main, { host })
  await worker.request('guard.toggle', { enabled: true })
  assert.equal(host.callsOf('workspace.rename').length, 1)
  assert.equal(host.callsOf('project.setHidden').length, 2)

  // The person renamed the workspace and showed one project again while EN VIVO was on.
  host.respond('workspace.list', cleanWorkspaces('mi charla'))
  host.respond('project.list', cleanProjects(['p3']))
  const off = await worker.request('guard.toggle', { enabled: false })

  assert.equal(host.callsOf('workspace.rename').length, 1)
  assert.deepEqual(host.callsOf('project.setHidden').at(-1), {
    projectId: 'p3',
    hostId: 'local',
    hidden: false
  })
  assert.equal(
    host
      .callsOf('project.setHidden')
      .filter((call) => (call as { projectId: string }).projectId === 'p2').length,
    1
  )
  assert.deepEqual(off.layout, { renames: [], hidden: [] })
  await worker.deactivate()
})

test('a panic during clean layout locks the clean name and apagar unwinds both', async () => {
  const host = mockHost({
    settings: { cleanLayout: true, cleanLayoutName: '▶ stream', watcherEnabled: true }
  })
  host.respond('workspace.readContext', cleanContext)
  host.respond('workspace.list', cleanWorkspaces())
  host.respond('project.list', cleanProjects())
  host.respond('workspace.rename', { name: 'ok' })
  host.respond('terminal.read', {
    lines: ['$ export KEY=AKIAIOSFODNN7EXAMPLE', 'ok'],
    truncated: false
  })
  const worker = await mountWorker(main, { host })
  await worker.request('guard.toggle', { enabled: true })
  assert.equal(host.callsOf('workspace.rename').length, 1)

  host.respond('workspace.list', cleanWorkspaces('▶ stream'))
  host.respond('project.list', cleanProjects(['p2', 'p3']))
  host.respond('workspace.readContext', {
    ...cleanContext,
    terminals: [{ id: 'term-1', title: 'zsh' }]
  })
  const leak = await worker.request('guard.scan')
  assert.deepEqual(leak, { terminals: 1, hits: 1 })
  const afterPanic = await worker.request('guard.status')
  assert.equal(afterPanic.state, 'leak')
  assert.deepEqual(afterPanic.locked, [{ workspaceId: 'ws-1', original: '▶ stream' }])
  assert.deepEqual(afterPanic.hidden, [{ projectId: 'p1', hostId: 'local', name: 'app' }])
  assert.deepEqual(afterPanic.layout.renames, [
    { workspaceId: 'ws-1', original: 'app', applied: '▶ stream' }
  ])
  assert.deepEqual(afterPanic.layout.hidden, [
    { projectId: 'p2', hostId: 'local', name: 'otro' },
    { projectId: 'p3', hostId: 'local', name: 'notas' }
  ])
  assert.deepEqual(host.callsOf('workspace.rename').at(-1), { workspaceId: 'ws-1', name: LOCKED })
  assert.deepEqual(host.callsOf('project.setHidden').at(-1), {
    projectId: 'p1',
    hostId: 'local',
    hidden: true
  })

  host.respond('workspace.list', cleanWorkspaces(LOCKED))
  host.respond('project.list', cleanProjects(['p1', 'p2', 'p3']))
  const off = await worker.request('guard.toggle', { enabled: false })
  assert.equal(off.state, 'off')
  assert.deepEqual(host.callsOf('workspace.rename').at(-1), { workspaceId: 'ws-1', name: 'app' })
  const restoreShows = host
    .callsOf('project.setHidden')
    .filter((call) => (call as { hidden: boolean }).hidden === false)
  assert.deepEqual(
    new Set(restoreShows.map((call) => (call as { projectId: string }).projectId)),
    new Set(['p1', 'p2', 'p3'])
  )
  assert.deepEqual(off.layout, { renames: [], hidden: [] })
  assert.deepEqual(off.locked, [])
  assert.deepEqual(off.hidden, [])
  await worker.deactivate()
})

test('clean layout label is configurable and can be disabled in settings', async () => {
  const custom = mockHost({
    settings: { cleanLayout: true, cleanLayoutName: '🎥 vivo', watcherEnabled: false }
  })
  custom.respond('workspace.readContext', cleanContext)
  custom.respond('workspace.list', cleanWorkspaces())
  custom.respond('project.list', cleanProjects())
  custom.respond('workspace.rename', { name: 'ok' })
  const customWorker = await mountWorker(main, { host: custom })
  const customStatus = await customWorker.request('guard.toggle', { enabled: true })
  assert.deepEqual(custom.callsOf('workspace.rename'), [{ workspaceId: 'ws-1', name: '🎥 vivo' }])
  assert.deepEqual(customStatus.layout.renames, [
    { workspaceId: 'ws-1', original: 'app', applied: '🎥 vivo' }
  ])
  assert.equal(customStatus.settings.cleanLayoutName, '🎥 vivo')
  await customWorker.deactivate()

  const disabled = mockHost({
    settings: { cleanLayout: false, cleanLayoutName: '▶ stream', watcherEnabled: false }
  })
  disabled.respond('workspace.readContext', cleanContext)
  disabled.respond('workspace.list', cleanWorkspaces())
  disabled.respond('project.list', cleanProjects())
  const disabledWorker = await mountWorker(main, { host: disabled })
  const disabledStatus = await disabledWorker.request('guard.toggle', { enabled: true })
  assert.equal(disabled.callsOf('workspace.rename').length, 0)
  assert.equal(disabled.callsOf('project.setHidden').length, 0)
  assert.deepEqual(disabledStatus.layout, { renames: [], hidden: [] })
  assert.equal(disabledStatus.settings.cleanLayout, false)
  await disabledWorker.deactivate()
})

test('a worker restart re-applies the clean layout from storage', async () => {
  const host = mockHost({
    settings: { cleanLayout: true, cleanLayoutName: '▶ stream', watcherEnabled: false },
    storage: {
      state: {
        enabled: true,
        counters: { redactions: 0, incidents: 0 },
        snapshot: { renames: [], hidden: [] },
        layout: {
          renames: [{ workspaceId: 'ws-1', original: 'app', applied: '▶ stream' }],
          hidden: [{ projectId: 'p2', hostId: 'local', name: 'otro' }]
        },
        incidents: []
      }
    }
  })
  host.respond('workspace.list', cleanWorkspaces())
  host.respond('workspace.rename', { name: 'ok' })
  const worker = await mountWorker(main, { host })
  const status = await worker.request('guard.status')
  assert.deepEqual(host.callsOf('workspace.rename'), [{ workspaceId: 'ws-1', name: '▶ stream' }])
  assert.deepEqual(host.callsOf('project.setHidden'), [
    { projectId: 'p2', hostId: 'local', hidden: true }
  ])
  assert.deepEqual(status.layout.renames, [
    { workspaceId: 'ws-1', original: 'app', applied: '▶ stream' }
  ])
  await worker.deactivate()
})

test('the self-test proves detection without touching the workspace when asked', async () => {
  const host = mockHost({ settings: { cleanLayout: false } })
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

// ---- OBS (obs-websocket 5.x) ---------------------------------------------------------------

/** A fake obs-websocket connection: the worker talks to it instead of a real OBS. */
class FakeObsSocket {
  readonly sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  onclose: (() => void) | null = null
  /** How many of the worker's requests already got an answer. */
  answered = 0

  constructor(readonly url: string) {}

  send(payload: string): void {
    this.sent.push(payload)
  }

  close(): void {
    this.closed = true
    this.onclose?.()
  }

  receive(message: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(message) })
  }

  /** Every op 6 (request) the worker sent, in order. */
  requests(): Record<string, unknown>[] {
    return this.sent
      .map((raw) => JSON.parse(raw) as { op: number; d?: Record<string, unknown> })
      .filter((message) => message.op === 6)
      .map((message) => message.d ?? {})
  }

  requestTypes(): string[] {
    return this.requests().map((data) => String(data.requestType))
  }

  /** Answers the oldest unanswered request, as OBS would. */
  answerNext(result = true): boolean {
    const requests = this.requests()
    const data = requests[this.answered]
    if (!data) return false
    this.answered += 1
    this.receive({
      op: 7,
      d: {
        requestType: data.requestType,
        requestId: data.requestId,
        requestStatus: result
          ? { result: true, code: 100 }
          : { result: false, code: 500, comment: 'Recording is not active' }
      }
    })
    return true
  }
}

/** Answers whatever the worker sent until `requestType` arrives, then answers that one too. */
async function answerUpTo(socket: FakeObsSocket, requestType: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const next = socket.requests()[socket.answered]
    if (next && next.requestType === requestType) {
      socket.answerNext(true)
      return
    }
    if (next) {
      socket.answerNext(true)
      continue
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for a ${requestType} request`)
}

/** Polls until `done` holds: the OBS bridge is asynchronous on purpose. */
async function waitFor<T>(read: () => T, done: (value: T) => boolean, label: string): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await read()
    if (done(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${label}`)
}

const OBS_HELLO = {
  op: 0,
  d: {
    obsWebSocketVersion: '5.4.2',
    rpcVersion: 1,
    authentication: { challenge: 'c-1', salt: 's-1' }
  }
}

test('OBS is off by default: EN VIVO opens no socket and says so in the panel', async () => {
  const host = mockHost({ settings: { cleanLayout: false, watcherEnabled: false } })
  host.respond('workspace.readContext', cleanContext)
  host.respond('workspace.list', cleanWorkspaces())
  host.respond('project.list', cleanProjects())
  const worker = await mountWorker(main, { host })
  const status = await worker.request('guard.toggle', { enabled: true })

  assert.equal(status.obs.enabled, false)
  assert.equal(status.obs.state, 'disabled')
  assert.equal(status.obs.lastAction, null)
  assert.equal(status.obs.error, null)
  assert.equal(status.settings.obs.host, '127.0.0.1')
  assert.equal(status.settings.obs.port, 4455)
  assert.equal(status.settings.obs.passwordSet, false)
  assert.equal(status.settings.obs.streamDelaySec, 0)
  assert.equal(
    worker.logs.some((line) => line.includes('OBS')),
    false
  )
  await worker.deactivate()
})

test('an OBS that is not listening never fails EN VIVO, and the panel shows the error', async () => {
  const password = 'synthetic-obs-password-7f3a'
  const host = mockHost({
    settings: {
      cleanLayout: false,
      watcherEnabled: false,
      obsEnabled: true,
      obsHost: '127.0.0.1',
      obsPort: 9,
      obsPassword: password
    }
  })
  host.respond('workspace.readContext', context)
  host.respond('workspace.list', { workspaces: [workspaceRow()], truncated: false })
  const worker = await mountWorker(main, { host })

  const started = Date.now()
  const on = await worker.request('guard.toggle', { enabled: true })
  // Best-effort and asynchronous: EN VIVO resolves without waiting for OBS.
  assert.ok(Date.now() - started < 2_000)
  assert.equal(on.enabled, true)
  assert.equal(on.obs.enabled, true)

  const settled = await waitFor(
    () => worker.request('guard.status'),
    (status) => status.obs.state !== 'connecting',
    'the refused connection'
  )
  assert.equal(settled.state, 'live')
  assert.equal(settled.obs.state, 'error')
  assert.equal(typeof settled.obs.error, 'string')
  assert.equal(settled.obs.error?.includes(password), false)

  // A panic over a down bridge still does the rest of its job, and invents no OBS action.
  const answer = String(await worker.command('panic'))
  assert.equal(answer.includes('OBS'), false)
  const afterPanic = await worker.request('guard.status')
  assert.equal(afterPanic.lastIncident?.actions.some((action) => action.startsWith('OBS')), false)

  assert.equal(worker.logs.join('\n').includes(password), false)
  assert.equal(JSON.stringify(worker.posts).includes(password), false)
  assert.equal(JSON.stringify(host.data().storage).includes(password), false)
  await worker.deactivate()
})

test('with OBS on: clean scene on EN VIVO, safe scene and pause on a leak, resume and disconnect on apagar', async () => {
  const sockets: FakeObsSocket[] = []
  main.setObsSocketFactory((url) => {
    const socket = new FakeObsSocket(url)
    sockets.push(socket)
    return socket
  })
  const password = 'synthetic-obs-password-9d2c'
  try {
    const host = mockHost({
      settings: {
        cleanLayout: false,
        watcherEnabled: true,
        obsEnabled: true,
        obsHost: '127.0.0.1',
        obsPort: 4_455,
        obsPassword: password,
        obsLiveScene: 'Cámara',
        obsSafeScene: 'Volvemos',
        obsPauseRecordingOnPanic: true,
        obsStreamDelaySec: 8
      }
    })
    host.respond('workspace.readContext', context)
    host.respond('workspace.list', { workspaces: [workspaceRow()], truncated: false })
    host.respond('project.list', {
      projects: [
        { id: 'project-1', name: 'app', kind: 'git', hostId: 'local', path: '/work/app', hidden: false }
      ],
      truncated: false
    })
    host.respond('terminal.read', {
      lines: ['$ export KEY=AKIAIOSFODNN7EXAMPLE'],
      truncated: false
    })

    const worker = await mountWorker(main, { host })
    await worker.request('guard.toggle', { enabled: true })

    const socket = await waitFor(
      () => sockets.at(0) ?? null,
      (value) => value !== null,
      'the OBS socket'
    )
    assert.equal(socket.url, 'ws://127.0.0.1:4455')
    socket.receive(OBS_HELLO)
    const identify = JSON.parse(socket.sent.at(0) ?? '{}') as { op: number; d: Record<string, unknown> }
    assert.equal(identify.op, 1)
    assert.equal(typeof identify.d.authentication, 'string')
    assert.equal(socket.sent.join('\n').includes(password), false)

    socket.receive({ op: 2, d: { negotiatedRpcVersion: 1 } })
    await answerUpTo(socket, 'SetCurrentProgramScene')
    assert.deepEqual(socket.requests().at(-1)?.requestData, { sceneName: 'Cámara' })

    const connected = await waitFor(
      () => worker.request('guard.status'),
      (status) => status.obs.lastAction !== null,
      'the clean scene in the panel'
    )
    assert.equal(connected.obs.state, 'connected')
    assert.equal(connected.obs.scene, 'Cámara')
    assert.equal(connected.obs.lastAction, 'escena EN VIVO «Cámara»')
    assert.equal(connected.obs.streamDelaySec, 8)

    // The leak: the safe scene goes up first, then the recording is paused.
    const scanning = worker.request('guard.scan')
    await answerUpTo(socket, 'SetCurrentProgramScene')
    assert.deepEqual(
      socket
        .requests()
        .filter((request) => request.requestType === 'SetCurrentProgramScene')
        .at(-1)?.requestData,
      { sceneName: 'Volvemos' }
    )
    await answerUpTo(socket, 'PauseRecord')
    assert.deepEqual(await scanning, { terminals: 1, hits: 1 })

    const frozen = await waitFor(
      () => worker.request('guard.status'),
      (status) => status.obs.recordingPaused,
      'the paused recording in the panel'
    )
    assert.equal(frozen.state, 'leak')
    assert.deepEqual(frozen.lastIncident?.actions.slice(0, 3), [
      'notificación',
      'status ⛔ FUGA',
      'OBS: escena segura «Volvemos»'
    ])
    assert.equal(frozen.lastIncident?.actions.includes('OBS: grabación en pausa'), true)

    // Apagar: the guard resumes what it paused and drops the socket.
    const turningOff = worker.request('guard.toggle', { enabled: false })
    await answerUpTo(socket, 'ResumeRecord')
    await turningOff
    assert.equal(socket.closed, true)
    const off = await worker.request('guard.status')
    assert.equal(off.obs.state, 'disconnected')
    assert.equal(off.obs.recordingPaused, false)
    assert.equal(worker.logs.join('\n').includes(password), false)
    await worker.deactivate()
  } finally {
    main.setObsSocketFactory(null)
  }
})

test('leavePausedOnOff keeps OBS paused instead of resuming it on apagar', async () => {
  const sockets: FakeObsSocket[] = []
  main.setObsSocketFactory((url) => {
    const socket = new FakeObsSocket(url)
    sockets.push(socket)
    return socket
  })
  try {
    const host = mockHost({
      settings: {
        cleanLayout: false,
        watcherEnabled: false,
        obsEnabled: true,
        obsSafeScene: 'Volvemos',
        obsPauseRecordingOnPanic: true,
        obsLeavePausedOnOff: true
      }
    })
    host.respond('workspace.readContext', context)
    host.respond('workspace.list', { workspaces: [workspaceRow()], truncated: false })
    const worker = await mountWorker(main, { host })
    await worker.request('guard.toggle', { enabled: true })

    const socket = await waitFor(
      () => sockets.at(0) ?? null,
      (value) => value !== null,
      'the OBS socket'
    )
    socket.receive({ op: 0, d: { obsWebSocketVersion: '5.4.2', rpcVersion: 1 } })
    socket.receive({ op: 2, d: { negotiatedRpcVersion: 1 } })
    await waitFor(
      () => worker.request('guard.status'),
      (status) => status.obs.state === 'connected',
      'the OBS connection'
    )

    const panicking = worker.command('panic')
    await answerUpTo(socket, 'PauseRecord')
    await panicking
    await waitFor(
      () => worker.request('guard.status'),
      (status) => status.obs.recordingPaused,
      'the paused recording'
    )

    await worker.request('guard.toggle', { enabled: false })
    assert.equal(socket.requestTypes().includes('ResumeRecord'), false)
    assert.equal(socket.closed, true)
    assert.equal(
      worker.logs.some((line) => line.includes('queda en pausa por ajuste')),
      true
    )
    await worker.deactivate()
  } finally {
    main.setObsSocketFactory(null)
  }
})
