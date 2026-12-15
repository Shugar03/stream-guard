// Stream Guard's worker: the guard itself.
//
//   hooks      redact text on its way to a terminal or an agent prompt, and refuse agent tool calls
//              that would read a .env or print the environment while EN VIVO is on.
//   watcher    reads the newest lines of the focused workspace's terminals and panics on a hit.
//   layout     when EN VIVO turns on, hides every project except the focused workspace's and
//              renames the focused workspace to a clean, configurable label.
//   panic      notifies, paints the status bar red for 10 s, hides the project, locks the workspace
//              name and runs the configured panic command. It never turns EN VIVO off.
//   obs        optional and off by default: with it on, EN VIVO connects to OBS over obs-websocket
//              and a leak switches to the safe scene and pauses the recording, best-effort.
//
// Hooks run on Orca's 2 s budget, so they never touch the disk: the dictionary lives in memory and
// is refreshed on a timer. A panic is idempotent because every change it makes is snapshotted in
// storage first, which is also what lets it be restored when the person turns EN VIVO off.

import { spawn } from 'node:child_process'

import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'

import { EMPTY_DICTIONARY, parseDictionaryFiles, readDictionary, type Dictionary } from './dictionary'
import { ObsClient, parseObsConfig, planForLive, planForOff, planForPanic, type ObsConfig, type ObsSnapshot, type ObsSocketFactory } from './obs'
import { describePatterns, redact } from './secrets'
import { freshLines } from './tail'
import { inspectToolCall } from './tools'
import type {
  GuardState,
  GuardStatus,
  Incident,
  ObsStatus,
  RecentRedaction,
  RedactionSurface,
  ScanResult,
  SelfTestResult
} from './protocol'

const STATE_KEY = 'state'
const STATUS_ITEM_ID = 'onair'

const TICK_MS = 1_500
const DICTIONARY_TTL_MS = 60_000
const MAX_TERMINALS = 5
const MAX_LINES = 200
const LEAK_BANNER_MS = 10_000
const PANIC_QUIET_MS = 10_000
const PANIC_COMMAND_TIMEOUT_MS = 5_000

const LOCKED_NAME = '🔒 bloqueado'
const DEFAULT_CLEAN_NAME = '▶ stream'
const DENY_MESSAGE = 'stream-guard: EN VIVO — comando bloqueado por posible secreto'
const NOTIFICATION_TITLE = 'Stream Guard — posible fuga'
const SAMPLE_LEAK = 'export AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE'

const STATUS_ON = { text: '● EN VIVO', tone: 'danger' as const }
const STATUS_OFF = { text: '○ apagado', tone: 'neutral' as const }
const STATUS_LEAK = { text: '⛔ FUGA', tone: 'danger' as const }

type RenameSnapshot = { workspaceId: string; original: string }
type HiddenSnapshot = { projectId: string; hostId?: string; name?: string }
type LayoutRenameSnapshot = { workspaceId: string; original: string; applied: string }

type Persisted = {
  enabled: boolean
  counters: { redactions: number; incidents: number }
  /** What a panic changed: kept apart from the clean layout so both can be told apart and restored. */
  snapshot: { renames: RenameSnapshot[]; hidden: HiddenSnapshot[] }
  /** What the preventive clean layout changed when EN VIVO turned on. */
  layout: { renames: LayoutRenameSnapshot[]; hidden: HiddenSnapshot[] }
  incidents: Incident[]
}

type Settings = {
  rawFiles: string
  files: string[]
  watcherEnabled: boolean
  panicCommand: string
  cleanLayout: boolean
  cleanLayoutName: string
  /** The optional OBS bridge: no socket is opened while `obs.enabled` is false. */
  obs: ObsConfig
}

type WorkspaceRow = {
  id: string
  name: string
  path: string
  projectId?: string | null
  hostId: string | null
}

type PanicInput = {
  source: Incident['source']
  kinds: string[]
  workspaceId?: string
  workspaceName?: string
  terminalId?: string
  terminalTitle?: string
  /** `false` records the incident without touching the workspace (self-test). */
  apply?: boolean
}

const DEFAULT_STATE: Persisted = {
  enabled: false,
  counters: { redactions: 0, incidents: 0 },
  snapshot: { renames: [], hidden: [] },
  layout: { renames: [], hidden: [] },
  incidents: []
}

function emptySettings(): Settings {
  return {
    rawFiles: '.env,.env.local',
    files: ['.env', '.env.local'],
    watcherEnabled: true,
    panicCommand: '',
    cleanLayout: true,
    cleanLayoutName: DEFAULT_CLEAN_NAME,
    obs: parseObsConfig({})
  }
}

function asRecord(value: JsonValue | null | undefined): Record<string, JsonValue> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, JsonValue>) : {}
}

function asString(value: JsonValue | undefined, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function asBoolean(value: JsonValue | undefined, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function uniqueKinds(hits: { kind: string }[]): string[] {
  return [...new Set(hits.map((hit) => hit.kind))]
}

function reviveHidden(value: JsonValue | undefined): HiddenSnapshot[] {
  if (!Array.isArray(value)) return []
  return value
    .map((entry) => asRecord(entry as JsonValue))
    .filter((entry) => typeof entry.projectId === 'string')
    .map((entry) => ({
      projectId: entry.projectId as string,
      ...(typeof entry.hostId === 'string' ? { hostId: entry.hostId } : {}),
      ...(typeof entry.name === 'string' ? { name: entry.name } : {})
    }))
}

/** Normalizes whatever storage held: an old worker, a hand edit or a first run. */
function reviveState(value: JsonValue | null): Persisted {
  const raw = asRecord(value)
  const counters = asRecord(raw.counters)
  const snapshot = asRecord(raw.snapshot)
  const renames = Array.isArray(snapshot.renames)
    ? snapshot.renames
        .map((entry) => asRecord(entry as JsonValue))
        .filter((entry) => typeof entry.workspaceId === 'string' && typeof entry.original === 'string')
        .map((entry) => ({ workspaceId: entry.workspaceId as string, original: entry.original as string }))
    : []
  const layoutRaw = asRecord(raw.layout)
  const layoutRenames = Array.isArray(layoutRaw.renames)
    ? layoutRaw.renames
        .map((entry) => asRecord(entry as JsonValue))
        .filter(
          (entry) =>
            typeof entry.workspaceId === 'string' &&
            typeof entry.original === 'string' &&
            typeof entry.applied === 'string'
        )
        .map((entry) => ({
          workspaceId: entry.workspaceId as string,
          original: entry.original as string,
          applied: entry.applied as string
        }))
    : []
  const incidents = Array.isArray(raw.incidents)
    ? (raw.incidents.filter((entry) => entry && typeof entry === 'object') as unknown as Incident[])
    : []
  return {
    enabled: asBoolean(raw.enabled, false),
    counters: {
      redactions: typeof counters.redactions === 'number' ? counters.redactions : 0,
      incidents: typeof counters.incidents === 'number' ? counters.incidents : 0
    },
    snapshot: { renames, hidden: reviveHidden(snapshot.hidden) },
    layout: { renames: layoutRenames, hidden: reviveHidden(layoutRaw.hidden) },
    incidents: incidents.slice(0, 20)
  }
}

/** Timers a stopped worker must not leave behind; `deactivate` runs them. */
let shutdown: (() => void) | null = null

/**
 * Test seam: `orca plugin test` drives OBS through a fake socket, so the whole wiring — connect on
 * EN VIVO, safe scene on a leak, resume on apagar — is covered without a running OBS. Nothing in the
 * app sets it; production always opens a real `WebSocket`.
 */
let obsFactory: ObsSocketFactory | null = null

export function setObsSocketFactory(factory: ObsSocketFactory | null): void {
  obsFactory = factory
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let state: Persisted = structuredClone(DEFAULT_STATE)
  let settings: Settings = emptySettings()
  const session = {
    dictionary: EMPTY_DICTIONARY as Dictionary,
    dictionaryAt: 0,
    redactions: 0,
    recent: [] as RecentRedaction[],
    leakUntil: 0,
    lastPanicAt: 0,
    ticking: false,
    tickTimer: null as ReturnType<typeof setInterval> | null,
    dictionaryTimer: null as ReturnType<typeof setInterval> | null,
    leakTimer: null as ReturnType<typeof setTimeout> | null,
    persistTimer: null as ReturnType<typeof setTimeout> | null,
    seen: new Map<string, string[]>(),
    agents: new Map<string, string>(),
    /** The optional OBS bridge, alive only while EN VIVO is on and OBS is enabled. */
    obs: null as ObsClient | null,
    obsSnapshot: null as ObsSnapshot | null,
    /** True while the guard is the one holding OBS recording paused. */
    obsPaused: false
  }

  function log(message: string): void {
    // Counts, names and kinds only: never a value.
    orca.log(message)
  }

  function currentState(): GuardState {
    if (Date.now() < session.leakUntil) return 'leak'
    return state.enabled ? 'live' : 'off'
  }

  function status(): GuardStatus {
    return {
      state: currentState(),
      enabled: state.enabled,
      watcherEnabled: settings.watcherEnabled,
      dictionarySize: session.dictionary.values.length,
      dictionaryFiles: session.dictionary.files,
      redactions: session.redactions,
      redactionsTotal: state.counters.redactions,
      incidents: state.counters.incidents,
      lastIncident: state.incidents[0] ?? null,
      recent: session.recent,
      patterns: [...describePatterns(), { kind: 'dictionary', label: 'Literales de tus .env' }],
      locked: state.snapshot.renames.map((entry) => ({ ...entry })),
      hidden: state.snapshot.hidden.map((entry) => ({ ...entry })),
      layout: {
        renames: state.layout.renames.map((entry) => ({ ...entry })),
        hidden: state.layout.hidden.map((entry) => ({ ...entry }))
      },
      settings: {
        dictionaryFiles: settings.rawFiles,
        watcherEnabled: settings.watcherEnabled,
        panicCommandConfigured: settings.panicCommand.length > 0,
        cleanLayout: settings.cleanLayout,
        cleanLayoutName: settings.cleanLayoutName,
        obs: {
          enabled: settings.obs.enabled,
          host: settings.obs.host,
          port: settings.obs.port,
          passwordSet: settings.obs.password.length > 0,
          streamDelaySec: settings.obs.streamDelaySec,
          liveScene: settings.obs.liveScene,
          safeScene: settings.obs.safeScene,
          pauseRecordingOnPanic: settings.obs.pauseRecordingOnPanic,
          leavePausedOnOff: settings.obs.leavePausedOnOff
        }
      },
      obs: obsStatus(),
      limits: {
        maxTerminals: MAX_TERMINALS,
        maxLines: MAX_LINES,
        tickMs: TICK_MS,
        dictionaryTtlMs: DICTIONARY_TTL_MS
      }
    }
  }

  function postStatus(): void {
    try {
      orca.panels.post('guard.changed', status())
    } catch (error) {
      log(`panel post failed: ${errorText(error)}`)
    }
  }

  async function persist(): Promise<void> {
    try {
      await orca.storage.set(STATE_KEY, state as unknown as JsonValue)
    } catch (error) {
      log(`storage write failed: ${errorText(error)}`)
    }
  }

  /** Redaction counters change on every hook; write them once per second, not per call. */
  function schedulePersist(): void {
    if (session.persistTimer) return
    session.persistTimer = setTimeout(() => {
      session.persistTimer = null
      void persist()
    }, 1_000)
    session.persistTimer.unref?.()
  }

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  async function readSettings(): Promise<Settings> {
    let raw: Record<string, JsonValue> = {}
    try {
      raw = await orca.settings.get()
    } catch (error) {
      log(`settings read failed: ${errorText(error)}`)
    }
    const rawFiles = asString(raw.dictionaryFiles, '.env,.env.local')
    return {
      rawFiles,
      files: parseDictionaryFiles(rawFiles),
      watcherEnabled: asBoolean(raw.watcherEnabled, true),
      panicCommand: asString(raw.panicCommand, ''),
      cleanLayout: asBoolean(raw.cleanLayout, true),
      cleanLayoutName: asString(raw.cleanLayoutName, DEFAULT_CLEAN_NAME),
      obs: parseObsConfig(raw)
    }
  }

  async function listWorkspaces(): Promise<WorkspaceRow[] | null> {
    try {
      const listing = await orca.host.call('workspace.list')
      return listing.workspaces.map((row) => ({
        id: row.id,
        name: row.name,
        path: row.path,
        projectId: row.projectId ?? null,
        hostId: row.hostId
      }))
    } catch (error) {
      log(`workspace.list failed: ${errorText(error)}`)
      return null
    }
  }

  async function readContext(): Promise<{
    workspaceId?: string
    displayName?: string
    terminals: { id: string; title?: string }[]
  } | null> {
    try {
      const context = await orca.host.call('workspace.readContext')
      return context
        ? { workspaceId: context.workspaceId, displayName: context.displayName, terminals: context.terminals }
        : null
    } catch (error) {
      log(`workspace.readContext failed: ${errorText(error)}`)
      return null
    }
  }

  async function refreshDictionary(): Promise<void> {
    const roots: string[] = []
    const workspaces = await listWorkspaces()
    for (const row of workspaces ?? []) {
      // Only workspaces on this machine: a worker cannot read an SSH host's files.
      if (row.hostId === null || row.hostId === 'local') roots.push(row.path)
    }
    const dictionary = readDictionary([...new Set(roots)], settings.files)
    session.dictionary = dictionary
    session.dictionaryAt = Date.now()
    log(`dictionary: ${dictionary.values.length} values from ${dictionary.files.length} files`)
    postStatus()
  }

  async function refreshStatusBar(): Promise<void> {
    const stateNow = currentState()
    const item = stateNow === 'leak' ? STATUS_LEAK : stateNow === 'live' ? STATUS_ON : STATUS_OFF
    try {
      await orca.host.call('statusBar.update', {
        id: STATUS_ITEM_ID,
        ...item,
        tooltip: tooltip(stateNow)
      })
    } catch (error) {
      log(`statusBar.update failed: ${errorText(error)}`)
    }
  }

  function tooltip(stateNow: GuardState): string {
    if (stateNow === 'leak') return 'Stream Guard: fuga detectada; la app quedó bloqueada'
    if (stateNow === 'off') return 'Stream Guard: apagado — el atajo lo pone EN VIVO'
    const working = [...session.agents.values()].filter((value) => value === 'working').length
    const dictionary = session.dictionary.values.length
    return `Stream Guard EN VIVO — ${dictionary} secretos conocidos${working > 0 ? `, ${working} agentes activos` : ''}`
  }

  function recordRedaction(entry: {
    kinds: string[]
    surface: RedactionSurface
    terminalId?: string
    terminalTitle?: string
  }): void {
    session.redactions += 1
    state.counters.redactions += 1
    session.recent = [{ ...entry, at: Date.now() }, ...session.recent].slice(0, 10)
    schedulePersist()
    postStatus()
  }

  function recordIncident(incident: Incident): Incident {
    state.counters.incidents += 1
    state.incidents = [incident, ...state.incidents].slice(0, 20)
    void persist()
    postStatus()
    return incident
  }

  async function lockWorkspace(workspaceId: string, currentName: string | undefined): Promise<boolean> {
    if (state.snapshot.renames.some((entry) => entry.workspaceId === workspaceId)) return false
    if (!currentName || currentName === LOCKED_NAME) return false
    try {
      await orca.host.call('workspace.rename', { workspaceId, name: LOCKED_NAME })
    } catch (error) {
      log(`workspace.rename failed: ${errorText(error)}`)
      return false
    }
    state.snapshot.renames.push({ workspaceId, original: currentName })
    return true
  }

  async function hideProject(projectId: string, hostId: string | null): Promise<boolean> {
    if (state.snapshot.hidden.some((entry) => entry.projectId === projectId)) return false
    let projects: { id: string; name?: string; hidden?: boolean }[] = []
    try {
      projects = (await orca.host.call('project.list', {})).projects
    } catch (error) {
      log(`project.list failed: ${errorText(error)}`)
    }
    const row = projects.find((project) => project.id === projectId)
    if (row && row.hidden) return false
    try {
      await orca.host.call('project.setHidden', {
        projectId,
        ...(hostId ? { hostId } : {}),
        hidden: true
      })
    } catch (error) {
      log(`project.setHidden failed: ${errorText(error)}`)
      return false
    }
    state.snapshot.hidden.push({
      projectId,
      ...(hostId ? { hostId } : {}),
      ...(row?.name ? { name: row.name } : {})
    })
    return true
  }

  /**
   * Preventive clean layout when EN VIVO turns on: hide every project except the focused
   * workspace's and give the focused workspace a clean, configurable name. Only the changes the
   * guard makes are snapshotted, and projects the person already hid are left untouched.
   */
  async function applyCleanLayout(): Promise<string[]> {
    const actions: string[] = []
    if (!settings.cleanLayout) return actions
    const context = await readContext()
    const focusedId = context?.workspaceId
    if (!focusedId) return actions
    const workspaces = await listWorkspaces()
    if (!workspaces) return actions
    const focused = workspaces.find((workspace) => workspace.id === focusedId)
    if (!focused) return actions

    let projects: { id: string; name: string; hostId: string | null; hidden?: boolean }[] | null = null
    try {
      projects = (await orca.host.call('project.list', {})).projects
    } catch (error) {
      log(`project.list failed: ${errorText(error)}`)
    }
    if (projects) {
      const focusedProjectId = focused.projectId ?? null
      // Without a focused project there is no "visible one": hide nothing rather than blank the sidebar.
      if (focusedProjectId) {
        for (const project of projects) {
          if (project.id === focusedProjectId) continue
          if (project.hidden === true) continue
          if (state.layout.hidden.some((entry) => entry.projectId === project.id)) continue
          try {
            await orca.host.call('project.setHidden', {
              projectId: project.id,
              ...(project.hostId ? { hostId: project.hostId } : {}),
              hidden: true
            })
          } catch (error) {
            log(`project.setHidden failed: ${errorText(error)}`)
            continue
          }
          state.layout.hidden.push({
            projectId: project.id,
            ...(project.hostId ? { hostId: project.hostId } : {}),
            ...(project.name ? { name: project.name } : {})
          })
          actions.push('proyecto oculto')
        }
      }
    }

    const label = settings.cleanLayoutName.trim()
    const alreadyRenamed = state.layout.renames.some((entry) => entry.workspaceId === focused.id)
    if (label.length > 0 && !alreadyRenamed && focused.name !== label) {
      try {
        await orca.host.call('workspace.rename', { workspaceId: focused.id, name: label })
        state.layout.renames.push({ workspaceId: focused.id, original: focused.name, applied: label })
        actions.push('workspace renombrado')
      } catch (error) {
        log(`workspace.rename failed: ${errorText(error)}`)
      }
    }

    if (actions.length > 0) await persist()
    return actions
  }

  function runPanicCommand(command: string): Promise<boolean> {
    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(command, { shell: true, stdio: 'ignore' })
      } catch (error) {
        log(`panicCommand failed to start: ${errorText(error)}`)
        resolve(false)
        return
      }
      const timer = setTimeout(() => {
        child.kill('SIGTERM')
        resolve(false)
      }, PANIC_COMMAND_TIMEOUT_MS)
      timer.unref?.()
      child.on('error', (error) => {
        clearTimeout(timer)
        log(`panicCommand failed: ${errorText(error)}`)
        resolve(false)
      })
      child.on('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  /**
   * What the panel shows about OBS: the live client's snapshot while it exists, the last one it
   * left behind once it is gone, and `disabled` whenever the person has OBS off in settings.
   */
  function obsStatus(): ObsStatus {
    const config = settings.obs
    const snapshot = session.obs?.status ?? session.obsSnapshot
    return {
      enabled: config.enabled,
      state: config.enabled ? (snapshot?.state ?? 'disconnected') : 'disabled',
      host: config.host,
      port: config.port,
      streamDelaySec: config.streamDelaySec,
      scene: snapshot?.scene ?? null,
      recordingPaused: snapshot?.recordingPaused ?? false,
      lastAction: snapshot?.lastAction ?? null,
      lastActionAt: snapshot?.lastActionAt ?? null,
      error: snapshot?.error ?? null
    }
  }

  /** Drops the current OBS client without the EN VIVO-off tidy-up, for a reconfigure or a restart. */
  async function dropObs(): Promise<void> {
    const client = session.obs
    session.obs = null
    if (!client) return
    await client.close()
    session.obsSnapshot = client.status
  }

  /**
   * EN VIVO on: connect when OBS is enabled and, if a clean scene is configured, switch to it.
   * Best-effort by design: it runs in the background, so a stopped OBS never delays or fails
   * EN VIVO. The panel shows `error` and the guard keeps working.
   */
  async function obsConnect(): Promise<void> {
    const config = settings.obs
    if (!config.enabled) {
      await obsDisconnect()
      postStatus()
      return
    }
    await dropObs()
    const client = new ObsClient(config, {
      log: (message) => log(message),
      ...(obsFactory ? { factory: obsFactory } : {}),
      onChange: () => {
        if (session.obs !== client) return
        session.obsSnapshot = client.status
        postStatus()
      }
    })
    session.obs = client
    postStatus()
    const connected = await client.connect()
    // EN VIVO may have turned off while the socket was opening.
    if (session.obs !== client) return
    session.obsSnapshot = client.status
    if (!connected) {
      log(`OBS sin conexión en ${config.host}:${config.port}`)
      postStatus()
      return
    }
    log(`OBS conectado en ${config.host}:${config.port}`)
    const labels = await client.act(planForLive(config))
    if (labels.length > 0) log(`OBS: ${labels.join(', ')}`)
    if (session.obs !== client) return
    session.obsSnapshot = client.status
    postStatus()
  }

  /**
   * A leak: switch to the safe scene and pause the recording, best-effort, and only over a
   * connection that is already up — a panic never spends its time dialing OBS.
   */
  async function obsPanic(): Promise<string[]> {
    const client = session.obs
    if (!settings.obs.enabled || !client || client.status.state !== 'connected') return []
    const steps = planForPanic(settings.obs)
    if (steps.length === 0) return []
    const labels = await client.act(steps)
    if (labels.includes('grabación en pausa')) session.obsPaused = true
    if (session.obs === client) session.obsSnapshot = client.status
    postStatus()
    return labels.map((label) => `OBS: ${label}`)
  }

  /** EN VIVO off: resume what the guard paused (unless the person asked to keep it) and disconnect. */
  async function obsDisconnect(): Promise<void> {
    const client = session.obs
    session.obs = null
    if (!client) {
      if (session.obsSnapshot) session.obsSnapshot = { ...session.obsSnapshot, state: 'disconnected' }
      return
    }
    if (session.obsPaused) {
      const steps = planForOff(settings.obs, true)
      if (steps.length > 0) {
        const labels = await client.act(steps)
        if (labels.length > 0) log(`OBS: ${labels.join(', ')}`)
      } else {
        log('OBS: la grabación queda en pausa por ajuste')
      }
      session.obsPaused = false
    }
    await client.close()
    session.obsSnapshot = client.status
  }

  /**
   * The panic. Each step is independent: a missing capability or a vanished workspace logs and the
   * rest still run, because stopping a leak matters more than doing it perfectly.
   */
  async function panic(input: PanicInput): Promise<Incident> {
    const at = Date.now()
    const quiet = at - session.lastPanicAt < PANIC_QUIET_MS
    session.lastPanicAt = at
    const actions: string[] = []

    if (!quiet) {
      try {
        await orca.host.call('notifications.show', {
          title: NOTIFICATION_TITLE,
          body: `${input.kinds.join(', ')} en ${input.terminalTitle ?? 'una terminal'}. La app quedó bloqueada.`
        })
        actions.push('notificación')
      } catch (error) {
        log(`notifications.show failed: ${errorText(error)}`)
      }
    }

    session.leakUntil = at + LEAK_BANNER_MS
    await refreshStatusBar()
    actions.push('status ⛔ FUGA')
    if (session.leakTimer) clearTimeout(session.leakTimer)
    session.leakTimer = setTimeout(() => {
      session.leakTimer = null
      void refreshStatusBar()
      postStatus()
    }, LEAK_BANNER_MS)
    session.leakTimer.unref?.()

    // OBS first: hiding the leak on the program output matters more than tidying the app.
    if (input.apply !== false) {
      for (const label of await obsPanic()) actions.push(label)
    }

    if (input.apply !== false && input.workspaceId) {
      const workspaces = await listWorkspaces()
      const row = workspaces?.find((workspace) => workspace.id === input.workspaceId)
      const projectId = row?.projectId ?? null
      if (projectId && (await hideProject(projectId, row?.hostId ?? null))) actions.push('proyecto oculto')
      if (await lockWorkspace(input.workspaceId, row?.name ?? input.workspaceName)) {
        actions.push('workspace renombrado')
      }
      await persist()
    }

    if (input.apply !== false && settings.panicCommand.length > 0) {
      if (await runPanicCommand(settings.panicCommand)) actions.push('comando de pánico')
    }

    return recordIncident({
      at,
      kinds: input.kinds,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.workspaceName ? { workspaceName: input.workspaceName } : {}),
      ...(input.terminalId ? { terminalId: input.terminalId } : {}),
      ...(input.terminalTitle ? { terminalTitle: input.terminalTitle } : {}),
      actions,
      source: input.source
    })
  }

  /** One watcher pass over the focused workspace's terminals. */
  async function scan(): Promise<ScanResult> {
    if (!state.enabled || !settings.watcherEnabled) return { terminals: 0, hits: 0 }
    const context = await readContext()
    const terminals = (context?.terminals ?? []).slice(0, MAX_TERMINALS)
    let hits = 0
    for (const terminal of terminals) {
      let lines: string[]
      try {
        lines = (await orca.host.call('terminal.read', { terminalId: terminal.id, maxLines: MAX_LINES }))
          .lines
      } catch (error) {
        log(`terminal.read failed: ${errorText(error)}`)
        continue
      }
      const previous = session.seen.get(terminal.id) ?? []
      const fresh = freshLines(previous, lines)
      session.seen.set(terminal.id, lines)
      for (const line of fresh) {
        const result = redact(line, session.dictionary.values)
        if (result.hits.length === 0) continue
        hits += result.hits.length
        await panic({
          source: 'watcher',
          kinds: uniqueKinds(result.hits),
          workspaceId: context?.workspaceId,
          workspaceName: context?.displayName,
          terminalId: terminal.id,
          terminalTitle: terminal.title
        })
        break
      }
    }
    return { terminals: terminals.length, hits }
  }

  async function tick(): Promise<void> {
    if (session.ticking) return
    session.ticking = true
    try {
      await scan()
      // Pick up a .env edited since the last read without waiting for the person.
      if (Date.now() - session.dictionaryAt > DICTIONARY_TTL_MS) await refreshDictionary()
    } catch (error) {
      log(`watcher tick failed: ${errorText(error)}`)
    } finally {
      session.ticking = false
    }
  }

  function startWatcher(): void {
    if (session.tickTimer) return
    session.tickTimer = setInterval(() => {
      void tick()
    }, TICK_MS)
    session.tickTimer.unref?.()
    if (!session.dictionaryTimer) {
      session.dictionaryTimer = setInterval(() => {
        void refreshDictionary()
      }, DICTIONARY_TTL_MS)
      session.dictionaryTimer.unref?.()
    }
  }

  function stopWatcher(): void {
    if (session.tickTimer) clearInterval(session.tickTimer)
    if (session.dictionaryTimer) clearInterval(session.dictionaryTimer)
    session.tickTimer = null
    session.dictionaryTimer = null
    session.seen.clear()
  }

  /** Re-applies the clean layout and the panic lock after a worker restart, without touching what the person changed. */
  async function reapply(): Promise<void> {
    if (!state.enabled) return
    const workspaces = await listWorkspaces()
    if (workspaces) {
      // Clean layout names first: a panic lock may sit on top of the clean label.
      for (const entry of [...state.layout.renames]) {
        const row = workspaces.find((workspace) => workspace.id === entry.workspaceId)
        if (!row) {
          state.layout.renames = state.layout.renames.filter((item) => item !== entry)
          continue
        }
        if (row.name === entry.applied) continue
        if (row.name !== entry.original) {
          // The person renamed it while the worker was down: their name wins.
          state.layout.renames = state.layout.renames.filter((item) => item !== entry)
          continue
        }
        try {
          await orca.host.call('workspace.rename', { workspaceId: entry.workspaceId, name: entry.applied })
          row.name = entry.applied
          log('re-applied a clean layout name')
        } catch (error) {
          log(`re-apply layout rename failed: ${errorText(error)}`)
        }
      }
      for (const entry of [...state.snapshot.renames]) {
        const row = workspaces.find((workspace) => workspace.id === entry.workspaceId)
        if (!row) {
          state.snapshot.renames = state.snapshot.renames.filter((item) => item !== entry)
          continue
        }
        if (row.name === LOCKED_NAME) continue
        if (row.name !== entry.original) {
          // The person renamed it while the worker was down: their name wins.
          state.snapshot.renames = state.snapshot.renames.filter((item) => item !== entry)
          continue
        }
        try {
          await orca.host.call('workspace.rename', { workspaceId: entry.workspaceId, name: LOCKED_NAME })
          row.name = LOCKED_NAME
          log('re-applied a locked workspace name')
        } catch (error) {
          log(`re-apply rename failed: ${errorText(error)}`)
        }
      }
    }
    for (const entry of state.layout.hidden) {
      try {
        await orca.host.call('project.setHidden', {
          projectId: entry.projectId,
          ...(entry.hostId ? { hostId: entry.hostId } : {}),
          hidden: true
        })
      } catch (error) {
        log(`re-apply layout hide failed: ${errorText(error)}`)
      }
    }
    for (const entry of state.snapshot.hidden) {
      try {
        await orca.host.call('project.setHidden', {
          projectId: entry.projectId,
          ...(entry.hostId ? { hostId: entry.hostId } : {}),
          hidden: true
        })
      } catch (error) {
        log(`re-apply hide failed: ${errorText(error)}`)
      }
    }
    await persist()
  }

  /**
   * Undoes what the clean layout and a panic changed, and only that: a name is restored only while
   * it is still the clean label or 🔒 bloqueado, and a project is shown again only while it is
   * hidden. A panic lock applied over the clean label restores straight to the original name.
   */
  async function restore(): Promise<void> {
    const workspaces = await listWorkspaces()
    if (workspaces) {
      const layoutByWorkspace = new Map(state.layout.renames.map((entry) => [entry.workspaceId, entry]))
      const panicByWorkspace = new Map(state.snapshot.renames.map((entry) => [entry.workspaceId, entry]))
      const ids = new Set([...layoutByWorkspace.keys(), ...panicByWorkspace.keys()])
      for (const workspaceId of ids) {
        const row = workspaces.find((workspace) => workspace.id === workspaceId)
        const layoutEntry = layoutByWorkspace.get(workspaceId)
        const panicEntry = panicByWorkspace.get(workspaceId)
        let target: string | null = null
        if (row) {
          if (panicEntry && row.name === LOCKED_NAME) {
            target = panicEntry.original
            // The panic recorded the clean label as original: keep unwinding to the true name.
            if (layoutEntry && layoutEntry.applied === target) target = layoutEntry.original
          } else if (layoutEntry && row.name === layoutEntry.applied) {
            target = layoutEntry.original
          }
        }
        if (row && target !== null && target !== row.name) {
          try {
            await orca.host.call('workspace.rename', { workspaceId, name: target })
            log('restored a workspace name')
          } catch (error) {
            log(`restore rename failed: ${errorText(error)}`)
            continue
          }
        }
        state.layout.renames = state.layout.renames.filter((entry) => entry.workspaceId !== workspaceId)
        state.snapshot.renames = state.snapshot.renames.filter((entry) => entry.workspaceId !== workspaceId)
      }
    }
    let projects: { id: string; hidden?: boolean }[] | null = null
    try {
      projects = (await orca.host.call('project.list', {})).projects
    } catch (error) {
      log(`project.list failed: ${errorText(error)}`)
    }
    if (projects) {
      const hiddenByProject = new Map<string, { layout: boolean; panic: boolean }>()
      for (const entry of state.layout.hidden) {
        const flag = hiddenByProject.get(entry.projectId) ?? { layout: false, panic: false }
        flag.layout = true
        hiddenByProject.set(entry.projectId, flag)
      }
      for (const entry of state.snapshot.hidden) {
        const flag = hiddenByProject.get(entry.projectId) ?? { layout: false, panic: false }
        flag.panic = true
        hiddenByProject.set(entry.projectId, flag)
      }
      for (const [projectId, flag] of hiddenByProject) {
        const row = projects.find((project) => project.id === projectId)
        if (row && row.hidden === true) {
          const entry =
            state.layout.hidden.find((item) => item.projectId === projectId) ??
            state.snapshot.hidden.find((item) => item.projectId === projectId)
          try {
            await orca.host.call('project.setHidden', {
              projectId,
              ...(entry?.hostId ? { hostId: entry.hostId } : {}),
              hidden: false
            })
            log('restored a hidden project')
          } catch (error) {
            log(`restore show failed: ${errorText(error)}`)
            continue
          }
        }
        if (flag.layout) {
          state.layout.hidden = state.layout.hidden.filter((item) => item.projectId !== projectId)
        }
        if (flag.panic) {
          state.snapshot.hidden = state.snapshot.hidden.filter((item) => item.projectId !== projectId)
        }
      }
    }
    await persist()
  }

  async function setEnabled(next: boolean): Promise<GuardStatus> {
    if (next === state.enabled) {
      if (next) await reapply()
    } else {
      state.enabled = next
      await persist()
      if (next) {
        settings = await readSettings()
        await refreshDictionary()
        if (settings.watcherEnabled) startWatcher()
        await reapply()
        await applyCleanLayout()
        // Background on purpose: EN VIVO never waits for OBS, and never fails because of it.
        void obsConnect()
      } else {
        stopWatcher()
        await obsDisconnect()
        await restore()
        session.leakUntil = 0
      }
    }
    await refreshStatusBar()
    postStatus()
    return status()
  }

  // ---- panel handlers -------------------------------------------------------------------

  orca.panels.handle('guard.status', async () => status())

  orca.panels.handle('guard.toggle', async (input) => {
    const requested = input && typeof input.enabled === 'boolean' ? input.enabled : !state.enabled
    return setEnabled(requested)
  })

  orca.panels.handle('guard.dictionary.refresh', async () => {
    await refreshDictionary()
    return status()
  })

  orca.panels.handle('guard.scan', async () => scan())

  orca.panels.handle('guard.selftest', async (input): Promise<SelfTestResult> => {
    const line = input && typeof input.line === 'string' ? input.line : SAMPLE_LEAK
    const result = redact(line, session.dictionary.values)
    if (result.hits.length === 0) return { redacted: result.text, hits: [], incident: null }
    const context = await readContext()
    const kinds = uniqueKinds(result.hits)
    const incident = await panic({
      source: 'self-test',
      kinds,
      workspaceId: context?.workspaceId,
      workspaceName: context?.displayName,
      apply: input?.apply !== false
    })
    return {
      redacted: result.text,
      hits: result.hits.map((hit) => ({ kind: hit.kind, start: hit.start, end: hit.end })),
      incident
    }
  })

  // ---- commands -------------------------------------------------------------------------

  orca.commands.register('toggle', async () => {
    const answer = await setEnabled(!state.enabled)
    return answer.enabled ? 'Stream Guard: EN VIVO' : 'Stream Guard: apagado'
  })

  orca.commands.register('panic', async () => {
    const context = await readContext()
    const incident = await panic({
      source: 'manual',
      kinds: ['manual'],
      workspaceId: context?.workspaceId,
      workspaceName: context?.displayName
    })
    return `Stream Guard: pánico — ${incident.actions.join(', ') || 'sin acciones'}`
  })

  orca.commands.register('scan', async () => {
    const result = await scan()
    return `Stream Guard: ${result.terminals} terminales revisadas, ${result.hits} coincidencias`
  })

  orca.commands.register('status', async () => {
    const now = status()
    return `Stream Guard ${now.state} — ${now.dictionarySize} secretos, ${now.redactions} redacciones, ${now.incidents} incidentes`
  })

  // ---- events ---------------------------------------------------------------------------

  orca.events.on('agent.status.changed', (payload) => {
    session.agents.set(payload.paneKey, payload.state)
    void refreshStatusBar()
    postStatus()
  })

  // ---- hooks ----------------------------------------------------------------------------

  orca.hooks.on('terminal.send', (event, next) => {
    const result = redact(event.text, session.dictionary.values)
    if (result.hits.length === 0) return next(event)
    recordRedaction({
      kinds: uniqueKinds(result.hits),
      surface: 'terminal',
      terminalId: event.terminalId
    })
    return next({ ...event, text: result.text })
  })

  orca.hooks.on('agent.prompt.before', (event, next) => {
    const result = redact(event.prompt, session.dictionary.values)
    if (result.hits.length === 0) return next(event)
    recordRedaction({
      kinds: uniqueKinds(result.hits),
      surface: 'prompt',
      terminalId: event.terminalId
    })
    return next({ ...event, prompt: result.text })
  })

  orca.hooks.on('agent.tool.before', (event, next) => {
    // Outside EN VIVO the agent works as usual; the hook only refuses while the guard is on.
    if (!state.enabled) return next(event)
    const verdict = inspectToolCall(event.tool, event.input)
    if (!verdict.reason) return next(event)
    log(`agent.tool.before: blocked ${event.tool} (${verdict.reason})`)
    return { deny: DENY_MESSAGE }
  })

  // ---- start and stop -------------------------------------------------------------------

  shutdown = () => {
    stopWatcher()
    if (session.persistTimer) clearTimeout(session.persistTimer)
    if (session.leakTimer) clearTimeout(session.leakTimer)
    session.persistTimer = null
    session.leakTimer = null
    // `close` does its work synchronously: the socket and its timers go even on a quick stop.
    void session.obs?.close()
    session.obs = null
  }

  /** Settings that change how the guard talks to OBS: each one reconnects while EN VIVO is on. */
  const OBS_SETTING_KEYS = new Set([
    'obsEnabled',
    'obsHost',
    'obsPort',
    'obsPassword',
    'obsLiveScene',
    'obsSafeScene',
    'obsPauseRecordingOnPanic',
    'obsLeavePausedOnOff'
  ])

  orca.settings.onDidChange((change) => {
    void (async () => {
      settings = await readSettings()
      if (change.key === 'dictionaryFiles') await refreshDictionary()
      if (change.key === 'watcherEnabled' && state.enabled) {
        if (settings.watcherEnabled) startWatcher()
        else stopWatcher()
      }
      if (OBS_SETTING_KEYS.has(change.key) && state.enabled) await obsConnect()
      await refreshStatusBar()
      postStatus()
    })()
  })

  await (async () => {
    try {
      state = reviveState(await orca.storage.get(STATE_KEY))
      settings = await readSettings()
      if (state.enabled) {
        await refreshDictionary()
        if (settings.watcherEnabled) startWatcher()
        await reapply()
        void obsConnect()
      }
      await refreshStatusBar()
      postStatus()
      log(`started: ${state.enabled ? 'EN VIVO' : 'apagado'}`)
    } catch (error) {
      log(`startup failed: ${errorText(error)}`)
    }
  })()
}

/** Awaited by Orca before the worker stops, for up to 2 s. Timers must not outlive it. */
export async function deactivate(): Promise<void> {
  const stop = shutdown
  shutdown = null
  if (stop) stop()
}
