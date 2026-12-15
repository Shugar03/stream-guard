// The panel as a person uses it: state, toggle, self-test, and the counters it draws.
import { assert, mockHost, mount, test } from 'orca/testing'

import { guardStatus } from './fixtures'
import type { GuardStatus } from './protocol'
import * as panel from './panel'

function hostWithState(initial: GuardStatus) {
  let current = initial
  return mockHost({
    requests: {
      'guard.status': () => current,
      'guard.toggle': ({ enabled }) => {
        const next = enabled ?? !current.enabled
        current = guardStatus({
          enabled: next,
          state: next ? 'live' : 'off',
          locked: next ? current.locked : [],
          hidden: next ? current.hidden : [],
          layout: next ? current.layout : { renames: [], hidden: [] }
        })
        return current
      },
      'guard.selftest': () => ({
        redacted: 'export AWS_KEY=[REDACTED:aws-access-key-id]',
        hits: [{ kind: 'aws-access-key-id', start: 17, end: 37 }],
        incident: null
      })
    }
  })
}

test('draws the live state, its counters and the last redaction', async () => {
  const view = await mount(panel, { host: hostWithState(guardStatus()) })
  assert.ok(view.find({ text: 'EN VIVO' }))
  assert.ok(view.find({ text: /2 en esta sesión/ }))
  assert.ok(view.find({ text: /7/ }))
  assert.ok(view.find({ text: /aws-access-key-id/ }))
  assert.ok(view.find({ text: /zsh/ }))
  assert.ok(view.find({ text: /Workspace renombrado/ }))
  // Clean layout and panic are shown apart, each with what it hid or renamed.
  assert.ok(view.find({ label: 'Layout limpio (EN VIVO)' }))
  assert.ok(view.find({ text: /app → ▶ stream/ }))
  assert.ok(view.find({ text: /Proyecto oculto: otro-proyecto/ }))
  assert.ok(view.find({ label: 'Bloqueado por una fuga (pánico)' }))
  assert.ok(view.find({ text: /▶ stream → 🔒 bloqueado/ }))
  assert.ok(view.find({ text: /Proyecto oculto: app/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('toggle apaga and back, and the self-test reports what it caught', async () => {
  const view = await mount(panel, { host: hostWithState(guardStatus()) })

  await view.press({ text: 'Apagar' })
  assert.ok(view.find({ text: '○ apagado' }) ?? view.find({ text: 'apagado' }))

  await view.press({ text: 'Poner EN VIVO' })
  assert.ok(view.find({ text: 'EN VIVO' }))

  await view.press({ text: 'Probar detección' })
  assert.ok(view.find({ text: /Detección OK: export AWS_KEY=\[REDACTED:aws-access-key-id\]/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
