// The OBS bridge without a live OBS: a fake socket drives the obs-websocket 5.x handshake, and the
// decision layer is pure, so nothing here needs port 4455 or a running OBS.
import { assert, test } from 'orca/testing'

import {
  ObsClient,
  identifyMessage,
  obsAuth,
  parseObsConfig,
  planForLive,
  planForOff,
  planForPanic,
  requestMessage,
  type ObsConfig,
  type ObsSocket
} from './obs'

/** The documented handshake, computed once with Python's hashlib so the test is not circular. */
const AUTH_VECTOR = {
  password: 'hunter2',
  salt: 'salt1',
  challenge: 'chal1',
  secret: '8oonF3qf7wacb6PuyuW0NHq2PQ6xOwYJqsmceuiq6eg=',
  authentication: 'hahETfBnJQnmBpyPhZ1ewDooF65gUBDXEED2eCynfdM='
}

class FakeSocket implements ObsSocket {
  readonly sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  onclose: (() => void) | null = null

  constructor(readonly url: string) {}

  send(payload: string): void {
    this.sent.push(payload)
  }

  close(): void {
    this.closed = true
    this.onclose?.()
  }

  /** Delivers one server message as a text frame. */
  receive(message: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(message) })
  }

  last(): Record<string, unknown> {
    const raw = this.sent.at(-1)
    if (raw === undefined) throw new Error('nothing was sent')
    return JSON.parse(raw) as Record<string, unknown>
  }
}

const HELLO = {
  op: 0,
  d: { obsWebSocketVersion: '5.4.2', rpcVersion: 1, authentication: { challenge: 'chal1', salt: 'salt1' } }
}

const config = (overrides: Partial<ObsConfig> = {}): ObsConfig => ({
  enabled: true,
  host: '127.0.0.1',
  port: 4455,
  password: AUTH_VECTOR.password,
  streamDelaySec: 8,
  liveScene: '',
  safeScene: '',
  pauseRecordingOnPanic: false,
  leavePausedOnOff: false,
  ...overrides
})

function connectFake(settings: ObsConfig = config()): { client: ObsClient; socket: FakeSocket; logs: string[] } {
  const socket = new FakeSocket('ws://127.0.0.1:4455')
  const logs: string[] = []
  const client = new ObsClient(settings, {
    factory: () => socket,
    log: (message) => logs.push(message)
  })
  return { client, socket, logs }
}

/** Runs the Hello → Identify → Identified handshake and returns the client ready to take requests. */
async function identified(settings: ObsConfig = config()): Promise<{ client: ObsClient; socket: FakeSocket; logs: string[] }> {
  const opened = connectFake(settings)
  const pending = opened.client.connect()
  opened.socket.receive(HELLO)
  opened.socket.receive({ op: 2, d: { negotiatedRpcVersion: 1 } })
  assert.equal(await pending, true)
  return opened
}

/** Answers the last request the client sent with `requestStatus`. */
function answer(socket: FakeSocket, result: boolean, extra: Record<string, unknown> = {}): void {
  const sent = socket.last()
  const data = sent.d as Record<string, unknown>
  socket.receive({
    op: 7,
    d: {
      requestType: data.requestType,
      requestId: data.requestId,
      requestStatus: result
        ? { result: true, code: 100 }
        : { result: false, code: 500, comment: 'Recording is not active' },
      ...(typeof extra.responseData === 'object' ? { responseData: extra.responseData } : {})
    }
  })
}

test('computes the obs-websocket 5.x authentication exactly as documented', () => {
  assert.equal(obsAuth(AUTH_VECTOR.password, AUTH_VECTOR.salt, AUTH_VECTOR.challenge), AUTH_VECTOR.authentication)
  const identify = identifyMessage(AUTH_VECTOR.password, HELLO.d)
  assert.equal(identify.op, 1)
  const payload = identify.d as Record<string, unknown>
  assert.equal(payload.rpcVersion, 1)
  assert.equal(payload.eventSubscriptions, 0)
  assert.equal(payload.authentication, AUTH_VECTOR.authentication)
})

test('sends no authentication when OBS does not ask for one or no password is set', () => {
  const open = identifyMessage('', { obsWebSocketVersion: '5.4.2', rpcVersion: 1 })
  assert.deepEqual(open, { op: 1, d: { rpcVersion: 1, eventSubscriptions: 0 } })
  // OBS asked for a password and none is configured: the field is simply absent, so OBS rejects it
  // and the panel shows the error instead of the guard hanging.
  const missing = identifyMessage('', HELLO.d)
  assert.deepEqual(missing, { op: 1, d: { rpcVersion: 1, eventSubscriptions: 0 } })
})

test('requestMessage carries the request data only when there is some', () => {
  assert.deepEqual(requestMessage('PauseRecord', 'sg-1'), {
    op: 6,
    d: { requestType: 'PauseRecord', requestId: 'sg-1' }
  })
  assert.deepEqual(requestMessage('SetCurrentProgramScene', 'sg-2', { sceneName: 'Volvemos' }), {
    op: 6,
    d: {
      requestType: 'SetCurrentProgramScene',
      requestId: 'sg-2',
      requestData: { sceneName: 'Volvemos' }
    }
  })
})

test('settings default to OBS off, on 127.0.0.1:4455, and reject absurd ports', () => {
  const defaults = parseObsConfig({})
  assert.equal(defaults.enabled, false)
  assert.equal(defaults.host, '127.0.0.1')
  assert.equal(defaults.port, 4455)
  assert.equal(defaults.password, '')
  assert.equal(defaults.streamDelaySec, 0)
  assert.equal(defaults.pauseRecordingOnPanic, true)
  assert.equal(defaults.leavePausedOnOff, false)
  assert.equal(parseObsConfig({ obsEnabled: true, obsPort: 99_999 }).port, 4455)
  assert.equal(parseObsConfig({ obsEnabled: true, obsPort: 0 }).port, 4455)
  assert.equal(parseObsConfig({ obsEnabled: true, obsPort: 4_455 }).port, 4_455)
  assert.equal(parseObsConfig({ obsHost: '   ' }).host, '127.0.0.1')
  assert.equal(parseObsConfig({ obsStreamDelaySec: -5 }).streamDelaySec, 0)
})

test('the decisions are pure: live scene, safe scene plus pause, and the off tidy-up', () => {
  assert.deepEqual(planForLive(config()), [])
  assert.deepEqual(planForLive(config({ liveScene: 'Cámara' })), [
    { request: 'SetCurrentProgramScene', data: { sceneName: 'Cámara' }, label: 'escena EN VIVO «Cámara»' }
  ])
  assert.deepEqual(planForPanic(config()), [])
  assert.deepEqual(planForPanic(config({ safeScene: 'Volvemos', pauseRecordingOnPanic: true })), [
    { request: 'SetCurrentProgramScene', data: { sceneName: 'Volvemos' }, label: 'escena segura «Volvemos»' },
    { request: 'PauseRecord', label: 'grabación en pausa' }
  ])
  assert.deepEqual(planForOff(config({ leavePausedOnOff: true }), true), [])
  assert.deepEqual(planForOff(config(), false), [])
  assert.deepEqual(planForOff(config(), true), [{ request: 'ResumeRecord', label: 'grabación reanudada' }])
})

test('connects, identifies with the password, and switches scene on request', async () => {
  const { client, socket } = await identified()
  assert.equal(socket.url, 'ws://127.0.0.1:4455')
  assert.equal(client.status.state, 'connected')

  const pending = client.request('SetCurrentProgramScene', { sceneName: 'Cámara' })
  assert.equal(socket.last().op, 6)
  answer(socket, true)
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(client.status.state, 'connected')

  await client.close()
  assert.equal(socket.closed, true)
  assert.equal(client.status.state, 'disconnected')
})

test('a panic switches the safe scene and pauses, and reports the pause in the snapshot', async () => {
  const { client, socket } = await identified(config({ safeScene: 'Volvemos', pauseRecordingOnPanic: true }))

  const acting = client.act(planForPanic(config({ safeScene: 'Volvemos', pauseRecordingOnPanic: true })))
  answer(socket, true)
  await new Promise((resolve) => setImmediate(resolve))
  answer(socket, true)
  const labels = await acting

  assert.deepEqual(labels, ['escena segura «Volvemos»', 'grabación en pausa'])
  assert.equal(client.status.scene, 'Volvemos')
  assert.equal(client.status.recordingPaused, true)
  assert.equal(client.status.lastAction, 'grabación en pausa')
  assert.equal(client.status.error, null)
  await client.close()
})

test('a rejected request is reported and does not stop the next step', async () => {
  const { client, socket, logs } = await identified(config({ safeScene: 'Volvemos', pauseRecordingOnPanic: true }))
  const acting = client.act(planForPanic(config({ safeScene: 'Volvemos', pauseRecordingOnPanic: true })))

  // OBS does not know that scene: the pause still runs.
  answer(socket, false)
  await new Promise((resolve) => setImmediate(resolve))
  answer(socket, true)
  const labels = await acting

  assert.deepEqual(labels, ['grabación en pausa'])
  assert.equal(client.status.scene, null)
  assert.equal(client.status.recordingPaused, true)
  assert.equal(logs.some((line) => line.includes('SetCurrentProgramScene')), true)
  await client.close()
})

test('requests fail cleanly with no connection and after OBS closes the socket', async () => {
  const socket = new FakeSocket('ws://127.0.0.1:4455')
  const client = new ObsClient(config(), { factory: () => socket })
  const offline = await client.request('PauseRecord')
  assert.deepEqual(offline, { ok: false, error: 'sin conexión con OBS' })

  const pending = client.connect()
  socket.receive(HELLO)
  socket.receive({ op: 2, d: { negotiatedRpcVersion: 1 } })
  assert.equal(await pending, true)

  const inFlight = client.request('SetCurrentProgramScene', { sceneName: 'X' })
  socket.onclose?.()
  const result = await inFlight
  assert.equal(result.ok, false)
  assert.match(result.error ?? '', /cerró la conexión/)
  assert.equal(client.status.state, 'disconnected')
  assert.equal(client.status.recordingPaused, false)
})

test('a connection OBS closes before Identified is an error, not a hang', async () => {
  const socket = new FakeSocket('ws://127.0.0.1:4455')
  const client = new ObsClient(config(), { factory: () => socket })
  const pending = client.connect()
  socket.onclose?.()
  assert.equal(await pending, false)
  assert.equal(client.status.state, 'error')
  assert.match(client.status.error ?? '', /cerró la conexión/)
})

test('a socket that cannot be opened lands in error and never leaks the password', async () => {
  const logs: string[] = []
  const client = new ObsClient(config({ port: 4_455 }), {
    factory: () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:4455')
    },
    log: (line) => logs.push(line)
  })
  assert.equal(await client.connect(), false)
  assert.equal(client.status.state, 'error')
  assert.match(client.status.error ?? '', /ECONNREFUSED/)
  assert.equal(JSON.stringify(client.status).includes(AUTH_VECTOR.password), false)
  assert.equal(logs.join('\n').includes(AUTH_VECTOR.password), false)
  assert.equal(client.url, 'ws://127.0.0.1:4455')
})
