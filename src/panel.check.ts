// `orca plugin check` renders the panel once per scenario: apagado, EN VIVO, and after a leak.
import { defineCheck } from 'orca/testing'

import { guardStatus } from './fixtures'
import type { GuardStatus } from './protocol'

function answered(status: GuardStatus) {
  return {
    requests: {
      'guard.status': status,
      'guard.toggle': status,
      'guard.scan': { terminals: 5, hits: 0 },
      'guard.selftest': {
        redacted: 'export AWS_KEY=[REDACTED:aws-access-key-id]',
        hits: [{ kind: 'aws-access-key-id', start: 17, end: 37 }],
        incident: null
      }
    }
  }
}

export default defineCheck({
  apagado: answered(
    guardStatus({
      state: 'off',
      enabled: false,
      redactions: 0,
      redactionsTotal: 0,
      incidents: 0,
      lastIncident: null,
      recent: [],
      locked: [],
      hidden: [],
      layout: { renames: [], hidden: [] },
      obs: {
        enabled: false,
        state: 'disabled',
        host: '127.0.0.1',
        port: 4455,
        streamDelaySec: 0,
        scene: null,
        recordingPaused: false,
        lastAction: null,
        lastActionAt: null,
        error: null
      }
    })
  ),
  'en-vivo': answered(guardStatus()),
  'obs-caido': answered(
    guardStatus({
      obs: {
        enabled: true,
        state: 'error',
        host: '127.0.0.1',
        port: 4455,
        streamDelaySec: 8,
        scene: null,
        recordingPaused: false,
        lastAction: null,
        lastActionAt: null,
        error: 'OBS no respondió a tiempo'
      }
    })
  ),
  fuga: answered(
    guardStatus({
      state: 'leak',
      incidents: 2,
      lastIncident: {
        at: 1_700_000_000_000,
        kinds: ['dictionary', 'jwt'],
        workspaceId: 'ws-1',
        workspaceName: 'app',
        terminalId: 'term-1',
        terminalTitle: 'zsh',
        actions: ['notificación', 'status ⛔ FUGA', 'proyecto oculto', 'workspace renombrado'],
        source: 'watcher'
      }
    })
  )
})
