// A GuardStatus the panel and its check scenarios draw, so fixtures stay in one place.
import type { GuardStatus } from './protocol'

export function guardStatus(overrides: Partial<GuardStatus> = {}): GuardStatus {
  return {
    state: 'live',
    enabled: true,
    watcherEnabled: true,
    dictionarySize: 3,
    dictionaryFiles: ['/work/app/.env'],
    redactions: 2,
    redactionsTotal: 7,
    incidents: 1,
    lastIncident: {
      at: 1_700_000_000_000,
      kinds: ['aws-access-key-id'],
      workspaceId: 'ws-1',
      workspaceName: 'app',
      terminalId: 'term-1',
      terminalTitle: 'zsh',
      actions: ['notificación', 'status ⛔ FUGA', 'workspace renombrado'],
      source: 'watcher'
    },
    recent: [
      { kinds: ['aws-access-key-id'], surface: 'terminal', terminalId: 'term-1', terminalTitle: 'zsh', at: 1_700_000_000_000 },
      { kinds: ['dictionary'], surface: 'prompt', terminalId: 'term-2', terminalTitle: 'claude', at: 1_699_999_000_000 }
    ],
    patterns: [
      { kind: 'aws-access-key-id', label: 'AWS access key id (AKIA…)' },
      { kind: 'dictionary', label: 'Literales de tus .env' }
    ],
    locked: [{ workspaceId: 'ws-1', original: '▶ stream' }],
    hidden: [{ projectId: 'project-1', hostId: 'local', name: 'app' }],
    layout: {
      renames: [{ workspaceId: 'ws-1', original: 'app', applied: '▶ stream' }],
      hidden: [{ projectId: 'project-2', hostId: 'local', name: 'otro-proyecto' }]
    },
    settings: {
      dictionaryFiles: '.env,.env.local',
      watcherEnabled: true,
      panicCommandConfigured: false,
      cleanLayout: true,
      cleanLayoutName: '▶ stream',
      obs: {
        enabled: true,
        host: '127.0.0.1',
        port: 4455,
        passwordSet: true,
        streamDelaySec: 8,
        liveScene: 'Cámara',
        safeScene: 'Volvemos',
        pauseRecordingOnPanic: true,
        leavePausedOnOff: false
      }
    },
    obs: {
      enabled: true,
      state: 'connected',
      host: '127.0.0.1',
      port: 4455,
      streamDelaySec: 8,
      scene: 'Volvemos',
      recordingPaused: true,
      lastAction: 'escena segura «Volvemos»',
      lastActionAt: 1_700_000_000_000,
      error: null
    },
    limits: { maxTerminals: 5, maxLines: 200, tickMs: 1_500, dictionaryTtlMs: 60_000 },
    ...overrides
  }
}
