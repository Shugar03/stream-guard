// Stream Guard's panel. It never sees a secret: the worker sends kinds, counts, times and terminal
// names only.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  Heading,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Separator,
  set,
  Stack,
  Table,
  Text,
  type PanelContext
} from 'orca'

import type { GuardStatus } from './protocol'

/** What the worker last reported; null until it answers. */
const status = atom<GuardStatus | null>(null)
/** A short note from the last action the person asked for, such as a self-test. */
const note = atom<string | null>(null)
/** Why the worker could not be reached; null while it answers. */
const failure = atom<string | null>(null)

function stateLabel(value: GuardStatus): string {
  if (value.state === 'leak') return 'FUGA'
  if (value.state === 'live') return 'EN VIVO'
  return 'apagado'
}

function stateTone(value: GuardStatus): 'danger' | 'neutral' {
  return value.state === 'off' ? 'neutral' : 'danger'
}

function obsLabel(state: GuardStatus['obs']['state']): string {
  if (state === 'connected') return 'conectado'
  if (state === 'connecting') return 'conectando'
  if (state === 'error') return 'error'
  if (state === 'disconnected') return 'desconectado'
  return 'desactivado'
}

function obsTone(state: GuardStatus['obs']['state']): 'success' | 'warning' | 'danger' | 'neutral' {
  if (state === 'connected') return 'success'
  if (state === 'connecting') return 'warning'
  if (state === 'error') return 'danger'
  return 'neutral'
}

/** `1500` → `1.5`; `2000` → `2`. */
function seconds(ms: number): string {
  return (ms / 1000).toFixed(1).replace(/\.0$/, '')
}

async function refresh(): Promise<void> {
  try {
    set(status, await plugin.request('guard.status'))
    set(failure, null)
  } catch (error) {
    set(failure, error instanceof Error ? error.message : String(error))
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function toggle(current: GuardStatus): Promise<void> {
  set(note, null)
  try {
    set(status, await plugin.request('guard.toggle', { enabled: !current.enabled }))
    set(failure, null)
  } catch (error) {
    set(failure, reason(error))
  }
}

async function scanNow(live: boolean): Promise<void> {
  if (!live) return
  try {
    const result = await plugin.request('guard.scan')
    set(note, `Revisión al instante: ${result.terminals} terminales, ${result.hits} coincidencias.`)
    await refresh()
  } catch (error) {
    set(failure, reason(error))
  }
}

async function runSelfTest(): Promise<void> {
  try {
    const result = await plugin.request('guard.selftest', { apply: false })
    set(
      note,
      result.hits.length > 0
        ? `Detección OK: ${result.redacted}`
        : 'No se detectó nada en la línea de prueba.'
    )
    await refresh()
  } catch (error) {
    set(failure, reason(error))
  }
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('guard.changed', (payload) => set(status, payload)))
  void refresh()
}

export default function Panel() {
  const value = read(status)
  const message = read(note)
  const problem = read(failure)

  if (value === null) {
    return (
      <Stack gap="sm">
        <Heading>Stream Guard</Heading>
        {problem === null ? (
          <Text muted size="sm">Conectando con el worker…</Text>
        ) : (
          <Callout tone="warning" icon="warning" title="No se pudo hablar con el worker">
            <Stack gap="xs">
              <Text size="xs">{problem}</Text>
              <Button variant="outline" icon="refresh" onPress={() => refresh()}>
                Reintentar
              </Button>
            </Stack>
          </Callout>
        )}
      </Stack>
    )
  }

  const live = value.enabled
  const incident = value.lastIncident
  const recentRows = value.recent.map((entry, index) => ({
    key: `${entry.at}-${index}`,
    cells: {
      kind: entry.kinds.join(', '),
      surface: entry.surface === 'terminal' ? 'terminal' : 'prompt',
      where: entry.terminalTitle ?? entry.terminalId ?? '—',
      when: { type: 'relative' as const, at: entry.at, format: 'duration' as const }
    }
  }))

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Stream Guard</Heading>
        <Badge tone={stateTone(value)}>{stateLabel(value)}</Badge>
      </Row>
      <Text muted size="xs">
        Redacta secretos antes de que lleguen a una terminal o a un agente, y vigila la salida de
        tus terminales mientras estás EN VIVO.
      </Text>

      <Row gap="xs" wrap>
        <Button
          tone={live ? 'danger' : 'accent'}
          icon={live ? 'stop' : 'play'}
          onPress={() => toggle(value)}
        >
          {live ? 'Apagar' : 'Poner EN VIVO'}
        </Button>
        <Button variant="outline" icon="search" disabled={!live} onPress={() => scanNow(live)}>
          Revisar ahora
        </Button>
        <Button variant="ghost" icon="refresh" onPress={() => runSelfTest()}>
          Probar detección
        </Button>
      </Row>

      {problem === null ? null : (
        <Callout tone="warning" icon="warning" title="El worker no respondió">
          <Text size="xs">{problem}</Text>
        </Callout>
      )}

      {message === null ? null : (
        <Callout tone="accent" icon="check" title="Última acción">
          <Text size="xs">{message}</Text>
        </Callout>
      )}

      <Card title="Estado">
        <KeyValue
          items={[
            { label: 'Modo', value: stateLabel(value), tone: stateTone(value) },
            {
              label: 'Redacciones',
              value: `${value.redactions} en esta sesión`,
              code: false
            },
            { label: 'Acumuladas', value: value.redactionsTotal },
            {
              label: 'Diccionario',
              value: `${value.dictionarySize} ${
                value.dictionarySize === 1 ? 'valor' : 'valores'
              } de ${value.dictionaryFiles.length} ${
                value.dictionaryFiles.length === 1 ? 'archivo' : 'archivos'
              }`
            },
            {
              label: 'Vigilancia',
              value: value.watcherEnabled
                ? `cada ${seconds(value.limits.tickMs)} s, hasta ${value.limits.maxTerminals} terminales`
                : 'pausada en ajustes'
            },
            { label: 'Incidentes', value: value.incidents },
            {
              label: 'Comando de pánico',
              value: value.settings.panicCommandConfigured ? 'configurado' : 'sin configurar'
            },
            {
              label: 'Layout limpio',
              value: value.settings.cleanLayout
                ? `enfocado → ${value.settings.cleanLayoutName.trim() || 'sin renombrar'}`
                : 'desactivado en ajustes'
            }
          ]}
        />
      </Card>

      <Card title="OBS">
        {value.obs.enabled ? (
          <Stack gap="xs">
            <Row justify="between" align="center">
              <Text size="xs">Conexión</Text>
              <Badge tone={obsTone(value.obs.state)}>{obsLabel(value.obs.state)}</Badge>
            </Row>
            <Text muted size="xs">
              {value.obs.host}:{value.obs.port} · obs-websocket 5.x
              {value.settings.obs.passwordSet ? ' · con contraseña' : ' · sin contraseña'}
            </Text>
            <Text size="xs">
              Última acción: {value.obs.lastAction ?? 'ninguna desde que arrancó EN VIVO'}
            </Text>
            {value.obs.scene === null ? null : (
              <Text size="xs">Escena que puso stream-guard: {value.obs.scene}</Text>
            )}
            {value.obs.recordingPaused ? <Text size="xs">Grabación: en pausa por stream-guard</Text> : null}
            {value.obs.error === null ? null : (
              <Text size="xs">Motivo: {value.obs.error}</Text>
            )}
            <Text muted size="xs">
              Retardo de stream: {value.obs.streamDelaySec} s. Es informativo: el delay se configura
              en OBS y obs-websocket no lo lee ni lo cambia.
            </Text>
            <Text muted size="xs">
              Mejor esfuerzo: si OBS no está abierto o rechaza un pedido, EN VIVO sigue andando y acá
              se ve el motivo. Al apagar EN VIVO se desconecta y reanuda la grabación que él pausó
              {value.settings.obs.leavePausedOnOff ? ' (salvo que dejes la pausa a propósito: está configurado así)' : ''}.
            </Text>
          </Stack>
        ) : (
          <Stack gap="xs">
            <Text muted size="xs">
              Desactivado en ajustes: stream-guard no abre ninguna conexión con OBS. Encendé «Conectar
              con OBS» para que EN VIVO use la escena limpia y la escena segura.
            </Text>
            {value.obs.lastAction === null ? null : (
              <Text muted size="xs">Última acción antes de apagarlo: {value.obs.lastAction}</Text>
            )}
          </Stack>
        )}
      </Card>

      {live || value.layout.renames.length > 0 || value.layout.hidden.length > 0 ? (
        <Card title="Layout limpio (EN VIVO)">
          {!value.settings.cleanLayout ? (
            <Text muted size="xs">
              Desactivado en ajustes: EN VIVO no oculta proyectos ni renombra el workspace enfocado.
            </Text>
          ) : value.layout.renames.length === 0 && value.layout.hidden.length === 0 ? (
            <Text muted size="xs">
              Sin cambios de layout: no hay otros proyectos para ocultar ni workspace que renombrar.
            </Text>
          ) : (
            <Stack gap="xs">
              {value.layout.renames.map((entry) => (
                <Text key={entry.workspaceId} size="xs">
                  Workspace renombrado: {entry.original} → {entry.applied}
                </Text>
              ))}
              {value.layout.hidden.map((entry) => (
                <Text key={entry.projectId} size="xs">
                  Proyecto oculto: {entry.name ?? entry.projectId}
                </Text>
              ))}
              <Text muted size="xs">
                Preventivo: se aplicó al prender EN VIVO. Apagar EN VIVO restaura solo lo que
                stream-guard cambió, salvo lo que hayas editado después.
              </Text>
            </Stack>
          )}
        </Card>
      ) : null}

      {value.locked.length === 0 && value.hidden.length === 0 ? null : (
        <Card title="Bloqueado por una fuga (pánico)">
          <Stack gap="xs">
            {value.locked.map((entry) => (
              <Text key={entry.workspaceId} size="xs">
                Workspace renombrado: {entry.original} → 🔒 bloqueado
              </Text>
            ))}
            {value.hidden.map((entry) => (
              <Text key={entry.projectId} size="xs">
                Proyecto oculto: {entry.name ?? entry.projectId}
              </Text>
            ))}
            <Text muted size="xs">
              Reactivo: se aplicó al detectar una fuga. Apagar EN VIVO restaura lo que stream-guard
              cambió, salvo lo que hayas editado después.
            </Text>
          </Stack>
        </Card>
      )}

      <Card title="Últimas redacciones">
        <Table
          label="Últimas redacciones"
          columns={[
            { key: 'kind', label: 'Tipo' },
            { key: 'surface', label: 'Origen' },
            { key: 'where', label: 'Terminal', hideBelow: 'md' },
            { key: 'when', label: 'Hace', align: 'end' }
          ]}
          rows={recentRows}
          maxHeight="md"
          emptyText="Todavía no se redactó nada."
        />
      </Card>

      <Collapsible
        title="Patrones activos"
        description={`${value.patterns.length} patrones, más los literales de tus archivos de diccionario`}
      >
        <List label="Patrones activos">
          {value.patterns.map((pattern) => (
            <ListItem key={pattern.kind} title={pattern.label} description={pattern.kind} />
          ))}
        </List>
      </Collapsible>

      <Card title="Último incidente">
        {incident === null ? (
          <Text muted size="xs">
            Ninguno. El watcher bloquea la app si aparece un secreto en una terminal.
          </Text>
        ) : (
          <Stack gap="xs">
            <Row justify="between">
              <Text size="xs" weight="semibold">
                {incident.kinds.join(', ')} · {incident.source}
              </Text>
              <Text muted size="xs">
                {incident.workspaceName ?? incident.workspaceId ?? 'sin workspace'}
              </Text>
            </Row>
            <Text size="xs">{incident.actions.join(' · ') || 'sin acciones'}</Text>
            {incident.terminalTitle === undefined ? null : (
              <Text muted size="xs">
                Terminal: {incident.terminalTitle}
              </Text>
            )}
          </Stack>
        )}
      </Card>

      <Separator />

      <Stack gap="xs">
        <Text muted size="xs">
          Atajo: Mod+Shift+U alterna EN VIVO. Apagar restaura el layout limpio y el bloqueo de
          pánico, pero no cancela la redacción de los hooks: los secretos se siguen tapando.
        </Text>
        <Text muted size="xs">
          Lo tipeado a mano no pasa por hooks: el watcher lo ve hasta {seconds(value.limits.tickMs)} s después,
          solo en el workspace enfocado, en sus primeros {value.limits.maxTerminals} terminales y en las últimas{' '}
          {value.limits.maxLines} líneas de cada una.
        </Text>
      </Stack>
    </Stack>
  )
}
