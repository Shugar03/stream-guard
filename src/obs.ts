// Optional OBS Studio bridge, over obs-websocket 5.x.
//
// Two layers, deliberately apart:
//
//   decisions   pure: what to ask OBS for on EN VIVO on, on a leak and on EN VIVO off. Tested
//               without a socket.
//   client      a tiny obs-websocket 5.x client over Node's built-in WebSocket: Hello → Identify
//               (with the documented SHA-256 challenge when OBS asks for a password) → Identified,
//               then request/response. No dependency, no reconnect loop, no events.
//
// The password never leaves this file's auth computation: logs carry host:port, request names and
// scene names only, and the panel sees a snapshot without it.
import { createHash } from 'node:crypto'

/** Where the OBS connection stands, as the panel shows it. */
export type ObsConnectionState = 'disabled' | 'disconnected' | 'connecting' | 'connected' | 'error'

export type ObsConfig = {
  /** Off by default: nothing opens a socket until the person configures OBS. */
  enabled: boolean
  host: string
  port: number
  password: string
  /** Informational: OBS's own stream delay, in seconds. obs-websocket cannot set it. */
  streamDelaySec: number
  /** Scene to switch to when EN VIVO turns on. Empty keeps whatever OBS is showing. */
  liveScene: string
  /** Scene to switch to on a leak. Empty switches nothing. */
  safeScene: string
  /** Best-effort `PauseRecord` on a leak; obs-websocket has no way to pause a stream. */
  pauseRecordingOnPanic: boolean
  /** Leave OBS recording paused when EN VIVO turns off. */
  leavePausedOnOff: boolean
}

export type ObsSnapshot = {
  state: ObsConnectionState
  /** The scene the guard last switched to, if any. */
  scene: string | null
  /** True while the guard is the one holding recording paused. */
  recordingPaused: boolean
  /** Last thing the guard did to OBS, in the person's words. */
  lastAction: string | null
  lastActionAt: number | null
  /** Why the connection is not up. Never carries the password. */
  error: string | null
}

/** One request the guard may send, with the label the panel and the incident show. */
export type ObsStep = {
  request: 'SetCurrentProgramScene' | 'PauseRecord' | 'ResumeRecord'
  data?: Record<string, unknown>
  label: string
}

export type ObsResult = { ok: boolean; error?: string; data?: Record<string, unknown> }

/** The slice of a WebSocket this client needs, so a test can drive it without a server. */
export type ObsSocket = {
  send(payload: string): void
  close(): void
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((error: unknown) => void) | null
  onclose: (() => void) | null
}

export type ObsSocketFactory = (url: string) => ObsSocket

export const OBS_DEFAULTS = {
  host: '127.0.0.1',
  port: 4455,
  streamDelaySec: 0,
  pauseRecordingOnPanic: true,
  leavePausedOnOff: false
} as const

const CONNECT_TIMEOUT_MS = 2_500
const REQUEST_TIMEOUT_MS = 2_000

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function count(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** A port the socket can actually dial, or the default. */
function port(value: unknown): number {
  const parsed = Math.trunc(count(value, OBS_DEFAULTS.port))
  return parsed > 0 && parsed <= 65_535 ? parsed : OBS_DEFAULTS.port
}

/** Reads the manifest settings; anything missing or malformed falls back to the default. */
export function parseObsConfig(raw: Record<string, unknown>): ObsConfig {
  const host = text(raw.obsHost, OBS_DEFAULTS.host).trim()
  return {
    enabled: flag(raw.obsEnabled, false),
    host: host.length > 0 ? host : OBS_DEFAULTS.host,
    port: port(raw.obsPort),
    password: text(raw.obsPassword, ''),
    streamDelaySec: Math.max(0, count(raw.obsStreamDelaySec, OBS_DEFAULTS.streamDelaySec)),
    liveScene: text(raw.obsLiveScene, '').trim(),
    safeScene: text(raw.obsSafeScene, '').trim(),
    pauseRecordingOnPanic: flag(raw.obsPauseRecordingOnPanic, OBS_DEFAULTS.pauseRecordingOnPanic),
    leavePausedOnOff: flag(raw.obsLeavePausedOnOff, OBS_DEFAULTS.leavePausedOnOff)
  }
}

// ---- decisions (pure) ---------------------------------------------------------------------

/** EN VIVO on: switch to the configured clean scene, or keep the current one. */
export function planForLive(config: ObsConfig): ObsStep[] {
  if (config.liveScene.length === 0) return []
  return [
    {
      request: 'SetCurrentProgramScene',
      data: { sceneName: config.liveScene },
      label: `escena EN VIVO «${config.liveScene}»`
    }
  ]
}

/**
 * A leak: hide the program output behind the safe scene, then pause the recording so the leak is
 * not kept. `SetCurrentProgramScene` is the only "freeze" obs-websocket 5.x offers.
 */
export function planForPanic(config: ObsConfig): ObsStep[] {
  const steps: ObsStep[] = []
  if (config.safeScene.length > 0) {
    steps.push({
      request: 'SetCurrentProgramScene',
      data: { sceneName: config.safeScene },
      label: `escena segura «${config.safeScene}»`
    })
  }
  if (config.pauseRecordingOnPanic) {
    steps.push({ request: 'PauseRecord', label: 'grabación en pausa' })
  }
  return steps
}

/** EN VIVO off: resume only what the guard paused, and only when the person did not ask to keep it. */
export function planForOff(config: ObsConfig, pausedByGuard: boolean): ObsStep[] {
  if (!pausedByGuard || config.leavePausedOnOff) return []
  return [{ request: 'ResumeRecord', label: 'grabación reanudada' }]
}

// ---- protocol (pure) ----------------------------------------------------------------------

/**
 * obs-websocket 5.x authentication, exactly as its docs define it:
 * `base64(sha256(base64(sha256(password + salt)) + challenge))`.
 */
export function obsAuth(password: string, salt: string, challenge: string): string {
  const secret = createHash('sha256').update(password + salt).digest('base64')
  return createHash('sha256').update(secret + challenge).digest('base64')
}

/** Op 1. The authentication field is only sent when OBS's Hello asked for one and a password is set. */
export function identifyMessage(
  password: string,
  hello: Record<string, unknown> | undefined
): Record<string, unknown> {
  const auth = hello && typeof hello === 'object' ? hello.authentication : undefined
  const challenge = auth && typeof auth === 'object' ? (auth as Record<string, unknown>).challenge : undefined
  const salt = auth && typeof auth === 'object' ? (auth as Record<string, unknown>).salt : undefined
  const payload: Record<string, unknown> = { rpcVersion: 1, eventSubscriptions: 0 }
  if (typeof challenge === 'string' && typeof salt === 'string' && password.length > 0) {
    payload.authentication = obsAuth(password, salt, challenge)
  }
  return { op: 1, d: payload }
}

/** Op 6. */
export function requestMessage(
  requestType: string,
  requestId: string,
  data?: Record<string, unknown>
): Record<string, unknown> {
  return {
    op: 6,
    d: {
      requestType,
      requestId,
      ...(data && Object.keys(data).length > 0 ? { requestData: data } : {})
    }
  }
}

type Message = { op: number; d?: Record<string, unknown> }

function parseMessage(raw: unknown): Message | null {
  let source: string
  if (typeof raw === 'string') source = raw
  else if (raw instanceof Uint8Array) source = new TextDecoder().decode(raw)
  else return null
  try {
    const parsed = JSON.parse(source) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    const message = parsed as Message
    return typeof message.op === 'number' ? message : null
  } catch {
    return null
  }
}

// ---- client -------------------------------------------------------------------------------

const defaultFactory: ObsSocketFactory = (url) => new WebSocket(url) as unknown as ObsSocket

export type ObsClientOptions = {
  /** Called whenever the snapshot changes, so the worker can re-post the panel status. */
  onChange?: () => void
  /** Counts, names and hosts only. The password never reaches it. */
  log?: (message: string) => void
  factory?: ObsSocketFactory
}

export class ObsClient {
  private socket: ObsSocket | null = null
  private identified = false
  private counter = 0
  private pending = new Map<
    string,
    { resolve: (result: ObsResult) => void; timer: ReturnType<typeof setTimeout> }
  >()
  private connectResolve: ((ok: boolean) => void) | null = null
  private snapshot: ObsSnapshot = {
    state: 'disconnected',
    scene: null,
    recordingPaused: false,
    lastAction: null,
    lastActionAt: null,
    error: null
  }

  constructor(
    private readonly config: ObsConfig,
    private readonly options: ObsClientOptions = {}
  ) {}

  get status(): ObsSnapshot {
    return { ...this.snapshot }
  }

  get url(): string {
    return `ws://${this.config.host}:${this.config.port}`
  }

  private update(patch: Partial<ObsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    this.options.onChange?.()
  }

  private fail(error: string): void {
    this.update({ state: 'error', error })
  }

  /** Connects and identifies. Resolves `false` on timeout, refusal or a rejected password. */
  async connect(): Promise<boolean> {
    if (this.socket) await this.close()
    this.update({ state: 'connecting', error: null })
    let socket: ObsSocket
    try {
      if (typeof WebSocket === 'undefined' && !this.options.factory) {
        this.fail('WebSocket no disponible en este Node')
        return false
      }
      socket = (this.options.factory ?? defaultFactory)(this.url)
    } catch (error) {
      this.fail(`no se pudo abrir el socket: ${errorText(error)}`)
      return false
    }
    this.socket = socket
    this.identified = false

    return new Promise<boolean>((resolve) => {
      const finish = (ok: boolean, error?: string): void => {
        if (!this.connectResolve) return
        this.connectResolve = null
        clearTimeout(timer)
        if (ok) {
          this.update({ state: 'connected', error: null })
        } else {
          this.fail(error ?? 'conexión fallida')
          // A rejected Identify can leave the socket open: nothing else will use it.
          try {
            socket.close()
          } catch {
            // Already closed: nothing to do.
          }
        }
        resolve(ok)
      }
      this.connectResolve = (ok) => finish(ok)
      const timer = setTimeout(() => finish(false, 'OBS no respondió a tiempo'), CONNECT_TIMEOUT_MS)
      timer.unref?.()

      socket.onmessage = (event) => {
        const message = parseMessage(event.data)
        if (!message) return
        if (message.op === 0) {
          try {
            socket.send(JSON.stringify(identifyMessage(this.config.password, message.d)))
          } catch (error) {
            finish(false, `identify falló: ${errorText(error)}`)
          }
          return
        }
        if (message.op === 2) {
          this.identified = true
          finish(true)
          return
        }
        this.settle(message)
      }
      socket.onerror = () => finish(false, 'OBS rechazó el socket')
      socket.onclose = () => {
        if (this.connectResolve) finish(false, 'OBS cerró la conexión')
        else this.dropped()
      }
    })
  }

  private dropped(): void {
    this.identified = false
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.resolve({ ok: false, error: 'OBS cerró la conexión' })
      this.pending.delete(id)
    }
    // A close right after a failed connect must not erase *why* it failed.
    this.update({
      state: this.snapshot.state === 'error' ? 'error' : 'disconnected',
      recordingPaused: false
    })
  }

  private settle(message: Message): void {
    if (message.op !== 7) return
    const payload = message.d
    if (!payload) return
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : ''
    const entry = this.pending.get(requestId)
    if (!entry) return
    this.pending.delete(requestId)
    clearTimeout(entry.timer)
    const status = payload.requestStatus
    const result =
      status && typeof status === 'object' ? (status as Record<string, unknown>).result : undefined
    if (result === true) {
      const data = payload.responseData
      entry.resolve({
        ok: true,
        ...(data && typeof data === 'object' ? { data: data as Record<string, unknown> } : {})
      })
      return
    }
    const comment = status && typeof status === 'object' ? (status as Record<string, unknown>).comment : undefined
    const code = status && typeof status === 'object' ? (status as Record<string, unknown>).code : undefined
    entry.resolve({
      ok: false,
      error: typeof comment === 'string' && comment.length > 0 ? comment : `OBS rechazó la petición (${String(code)})`
    })
  }

  /** One obs-websocket request. Never throws: a failure comes back as `{ ok: false }`. */
  async request(
    requestType: string,
    data?: Record<string, unknown>,
    timeoutMs = REQUEST_TIMEOUT_MS
  ): Promise<ObsResult> {
    const socket = this.socket
    if (!socket || !this.identified) return { ok: false, error: 'sin conexión con OBS' }
    const requestId = `sg-${++this.counter}`
    return new Promise<ObsResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        resolve({ ok: false, error: `${requestType} no respondió a tiempo` })
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(requestId, { resolve, timer })
      try {
        socket.send(JSON.stringify(requestMessage(requestType, requestId, data)))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(requestId)
        resolve({ ok: false, error: `${requestType} no se pudo enviar: ${errorText(error)}` })
      }
    })
  }

  /**
   * Runs the steps in order, each independent: one rejection does not stop the next. Returns the
   * labels that worked, and records the first failure in the snapshot for the panel.
   */
  async act(steps: ObsStep[]): Promise<string[]> {
    const done: string[] = []
    for (const step of steps) {
      const result = await this.request(step.request, step.data)
      if (!result.ok) {
        this.options.log?.(`OBS ${step.request} falló: ${result.error ?? 'sin detalle'}`)
        // The connection is fine: the reason belongs to the action, not to the connection state.
        this.update({
          lastAction: `${step.label}: ${result.error ?? 'falló'}`,
          lastActionAt: Date.now()
        })
        continue
      }
      done.push(step.label)
      const scene = step.request === 'SetCurrentProgramScene' ? String(step.data?.sceneName ?? '') : null
      this.update({
        ...(scene ? { scene } : {}),
        recordingPaused:
          step.request === 'PauseRecord' ? true : step.request === 'ResumeRecord' ? false : this.snapshot.recordingPaused,
        lastAction: step.label,
        lastActionAt: Date.now(),
        error: null
      })
    }
    return done
  }

  /** Disconnects. No request: obs-websocket has no goodbye op, so the socket is just closed. */
  async close(): Promise<void> {
    const socket = this.socket
    this.socket = null
    this.identified = false
    this.connectResolve?.(false)
    this.connectResolve = null
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.resolve({ ok: false, error: 'cliente cerrado' })
      this.pending.delete(id)
    }
    try {
      socket?.close()
    } catch {
      // Closing a socket that is already gone is not an error worth reporting.
    }
    this.update({ state: 'disconnected', recordingPaused: false })
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
