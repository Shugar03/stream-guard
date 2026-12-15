// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

/** Where a redaction happened: text Orca was about to type, or a prompt sent to an agent. */
export type RedactionSurface = 'terminal' | 'prompt'

/** One redaction, as the panel shows it. Never carries the secret value itself. */
export type RecentRedaction = {
  /** Secret kinds found, such as `aws-access-key-id` or `dictionary`. */
  kinds: string[]
  surface: RedactionSurface
  terminalId?: string
  terminalTitle?: string
  at: number
}

/** One panic: what the watcher saw and what stream-guard did about it. Never carries the value. */
export type Incident = {
  at: number
  kinds: string[]
  workspaceId?: string
  workspaceName?: string
  terminalId?: string
  terminalTitle?: string
  /** Human-readable steps that ran, in order. */
  actions: string[]
  /** `watcher`, `manual`, or `self-test`. */
  source: 'watcher' | 'manual' | 'self-test'
}

export type GuardState = 'live' | 'off' | 'leak'

export type PatternInfo = { kind: string; label: string }

/** The optional OBS bridge, as the panel shows it. Never carries the password. */
export type ObsStatus = {
  /** False until the person turns OBS on in settings: no socket is opened while it is off. */
  enabled: boolean
  state: 'disabled' | 'disconnected' | 'connecting' | 'connected' | 'error'
  host: string
  port: number
  /** OBS's own stream delay, informational: obs-websocket cannot read or set it. */
  streamDelaySec: number
  /** The scene the guard last switched to, if any. */
  scene: string | null
  /** True while the guard holds recording paused. */
  recordingPaused: boolean
  lastAction: string | null
  lastActionAt: number | null
  /** Why the bridge is not connected. Never carries the password. */
  error: string | null
}

export type GuardStatus = {
  state: GuardState
  enabled: boolean
  watcherEnabled: boolean
  dictionarySize: number
  dictionaryFiles: string[]
  /** Redactions since this worker started. */
  redactions: number
  /** Redactions since the plugin was installed. */
  redactionsTotal: number
  incidents: number
  lastIncident: Incident | null
  recent: RecentRedaction[]
  patterns: PatternInfo[]
  /** What the guard holds from its last panic: workspaces it locked, projects it hid. */
  locked: { workspaceId: string; original: string }[]
  hidden: { projectId: string; hostId?: string; name?: string }[]
  /** What the preventive clean layout changed when EN VIVO turned on, kept apart from the panic. */
  layout: {
    renames: { workspaceId: string; original: string; applied: string }[]
    hidden: { projectId: string; hostId?: string; name?: string }[]
  }
  settings: {
    dictionaryFiles: string
    watcherEnabled: boolean
    panicCommandConfigured: boolean
    cleanLayout: boolean
    cleanLayoutName: string
    obs: {
      enabled: boolean
      host: string
      port: number
      passwordSet: boolean
      streamDelaySec: number
      liveScene: string
      safeScene: string
      pauseRecordingOnPanic: boolean
      leavePausedOnOff: boolean
    }
  }
  /** State of the optional OBS Studio bridge. */
  obs: ObsStatus
  /** The plugin's own limits, so the panel never has to hard-code them. */
  limits: {
    maxTerminals: number
    maxLines: number
    tickMs: number
    dictionaryTtlMs: number
  }
}

export type ScanResult = { terminals: number; hits: number }

export type SelfTestResult = {
  redacted: string
  hits: { kind: string; start: number; end: number }[]
  incident: Incident | null
}

declare module 'orca' {
  interface PluginRequests {
    /** Everything the panel draws. */
    'guard.status': { output: GuardStatus }
    /** Turns EN VIVO on or off (flips it when `enabled` is absent). */
    'guard.toggle': { input: { enabled?: boolean }; output: GuardStatus }
    /** Reads the dictionary files again, now. */
    'guard.dictionary.refresh': { output: GuardStatus }
    /** Runs one watcher pass immediately. */
    'guard.scan': { output: ScanResult }
    /** Pushes one line through the live redactor, to prove detection without waiting for a leak. */
    'guard.selftest': { input: { line?: string; apply?: boolean }; output: SelfTestResult }
  }
  interface PluginPanelEvents {
    /** Posted after anything the panel shows changes. */
    'guard.changed': GuardStatus
  }
}
