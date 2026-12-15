# Stream Guard

EN VIVO mode for Orca. While it is on, stream-guard:

- **applies a clean layout when EN VIVO turns on**: hides every project except the focused
  workspace's project (or every project when the focused workspace has no project, e.g. a folder
  workspace) and renames the focused workspace to `▶ stream` (configurable), before any leak
  happens;
- **redacts secrets in hooks** before text reaches a terminal (`terminal.send`) or an agent prompt
  (`agent.prompt.before`), and **refuses** agent tool calls that would read a `.env` or print the
  environment (`agent.tool.before`);
- **watches the newest terminal output** of the focused workspace every 1.5 s and, on a hit,
  panics: notification, red `⛔ FUGA` status bar item for 10 s, the project hidden, the workspace
  renamed `🔒 bloqueado`, and an optional shell command;
- **optionally drives OBS** (off by default: no socket is opened until you configure it): on EN VIVO
  it connects over obs-websocket 5.x and can switch to a clean scene; on a leak it switches to a
  safe scene and pauses the recording, best-effort. The guard keeps working when OBS is closed;
- **restores** the names and hidden state it changed — both from the clean layout and from a panic
  — when you turn EN VIVO off, but only where the value is still the one it wrote;
- remembers its state, snapshots, counters and last 20 incidents in `orca.storage`, and re-applies
  the clean layout and lock when its worker restarts.

The panel shows state, counters, the last 10 redactions (kind, surface, terminal, when — never the
value), what the clean layout hid/renamed separately from what a panic hid/renamed, the OBS status
and its last action, the active patterns and the guard's own limits.

## Install

```bash
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin inspect .
orca plugin dev load .        # approve the fingerprint it prints
orca plugin open local.stream-guard   # or press the status bar item
```

`Mod+Shift+U` toggles EN VIVO (manifest keybinding on `toggle`). The status bar item `onair` is also
a button for the same command.

## Settings

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `dictionaryFiles` | string | `.env,.env.local` | Comma-separated, workspace-relative `.env` files whose **values** become literal secrets. Read on activate and every 60 s. |
| `watcherEnabled` | boolean | `true` | Poll the focused workspace's terminals while EN VIVO is on. |
| `panicCommand` | string | `""` | Shell command run with your account on a panic. Empty runs nothing. |
| `cleanLayout` | boolean | `true` | On EN VIVO, hide every project except the focused workspace's (all projects if it has no project) and rename the focused workspace. |
| `cleanLayoutName` | string | `▶ stream` | Temporary name for the focused workspace on EN VIVO. Empty: no rename. |
| `obsEnabled` | boolean | `false` | Connect to OBS over obs-websocket. **Off by default: while it is off, no socket is opened.** |
| `obsHost` | string | `127.0.0.1` | OBS WebSocket host, almost always this machine. |
| `obsPort` | number | `4455` | obs-websocket 5.x port, from OBS → Tools → WebSocket Server Settings. Out-of-range values fall back to 4455. |
| `obsPassword` | string | `""` | The obs-websocket password. Stored in Orca's local plugin settings; never logged, stored by the guard, or sent to the panel (the panel only sees `passwordSet`). |
| `obsStreamDelaySec` | number | `0` | **Informational.** obs-websocket cannot read or change OBS's stream delay; set it in OBS → Settings → Advanced and note the seconds here. |
| `obsLiveScene` | string | `""` | Scene OBS switches to when EN VIVO turns on. Empty keeps the current scene. A name OBS does not know is rejected and shown in the panel. |
| `obsSafeScene` | string | `""` | Scene that covers the program output on a leak (a "back in a moment" card). Empty switches nothing. |
| `obsPauseRecordingOnPanic` | boolean | `true` | Best-effort `PauseRecord` on a leak, so the leak is not kept. Fails harmlessly when OBS is not recording. |
| `obsLeavePausedOnOff` | boolean | `false` | Leave OBS recording paused when EN VIVO turns off, instead of resuming what the guard paused. |

The brief asked for `dictionaryFiles` default `[".env", ".env.local"]`. Orca's manifest settings
accept only string/number/boolean (no arrays), so it is a comma-separated string with the same
meaning; `parseDictionaryFiles` trims, dedupes and rejects absolute paths and `..`.

## Design

| File | Responsibility |
| --- | --- |
| `src/secrets.ts` | Pure, synchronous redactor: shape patterns plus literal dictionary values, `[REDACTED:<kind>]`, hits in original coordinates. No I/O, no Orca. |
| `src/dictionary.ts` | The only disk reads: parse `.env` files of local `workspace.list` rows. Values ≥ 8 chars, placeholders skipped, never logged. |
| `src/tools.ts` | Pure verdict for an agent tool call: sensitive path or environment-printing command. |
| `src/tail.ts` | Pure diff of the terminal line window, so each new line is checked once. |
| `src/obs.ts` | The optional OBS bridge: pure decisions (clean scene / safe scene / resume) plus a ~200-line obs-websocket 5.x client over Node's built-in `WebSocket`. No dependency, no reconnect loop, password never logged. |
| `src/worker.ts` | Hooks, watcher, panic, restore, storage, commands, panel requests, status bar. |
| `src/panel.tsx` | The components panel; talks only through declared `plugin.request` names. |
| `src/protocol.ts` | The panel ↔ worker contract, declared once by merging into `PluginRequests`/`PluginPanelEvents`. |

Two properties keep the 2 s hook budget safe: hooks never touch the disk (the dictionary is an
in-memory array refreshed on a timer), and every pattern compiles a fresh `RegExp` per call, so a
global `lastIndex` cannot leak between calls.

The redactor recognizes:

- AWS access key ids `AKIA[0-9A-Z]{16}`;
- GitHub tokens `gh[pousr]_…` and `github_pat_…`;
- `sk-…` API keys;
- JWTs `eyJ…​.…​.…`;
- PEM `-----BEGIN … PRIVATE KEY-----` blocks (and a header whose footer is missing);
- the password in `scheme://user:password@host` (the user and scheme stay readable);
- the token in `Authorization: Bearer …`;
- literal values from the dictionary, on word boundaries, so a secret inside a longer identifier is
  not half-redacted (and ordinary words are not).

## Decisions

- **`onError` is `pass` on all three hooks**: if the worker hangs, fails to start or is reloaded by
  an update, the text continues unredacted instead of denying every `terminal.send`, agent prompt
  and tool call. A broken guard must not take down the whole fleet's orchestration. Redaction still
  happens on the normal path; the guard's own refusals are explicit `deny` decisions, which
  `onError` does not change.
- **Panic keeps EN VIVO on**: the guard stays redacted and watching after a leak; only turning it
  off restores the workspace. A second panic within 10 s does not repeat the notification.
- **Preventive clean layout**: the brief allowed either a configurable list of projects to hide or
  "hide all except the focused one". The latter is the simpler design: no extra list format to
  parse, no editor UI, and the focused project always stays visible. It hides only projects
  `project.list` reports as visible (projects you already hid are not touched and not snapshotted)
  and leaves the focused workspace renamed to `cleanLayoutName`. If the focused workspace has no
  project (e.g. a folder workspace), every visible project is hidden so nothing leaks on stream
  (Bots stays untouched: the plugin only has `project.setHidden`). It is applied once when EN VIVO
  turns on (and re-applied after a worker restart), not on every focus change.
- **Clean layout and panic snapshots are separate**: the state keeps `layout` and `snapshot`
  independently so the panel can tell what the preventive layout changed from what a panic changed,
  and `status` exposes both. A panic during EN VIVO locks the already-renamed workspace (`▶ stream`
  → `🔒 bloqueado`) and records the clean label as its original; restoring unwinds both in one
  rename straight back to the name the workspace had before EN VIVO.
- **Restore is conservative**: a rename is restored only while the name is still the clean label
  (for the layout) or `🔒 bloqueado` (for a panic), and a project is shown again only while
  `project.list` reports it hidden. If you renamed or showed it yourself, your value wins and the
  snapshot is dropped.
- **Only the focused workspace is watched**: `workspace.readContext` is the only read model that
  gives terminal ids without a capability per workspace; the brief asks for exactly this.
- **Keybinding `Mod+Shift+U`**: "U" for unguarded/live, unused by Orca's defaults, and portable
  (`Mod` is Cmd on macOS, Ctrl elsewhere).
- **No new dependencies and no `node_modules`**: only Node built-ins (`node:fs`, `node:path`,
  `node:child_process`, `node:crypto`) plus the global `WebSocket` Node 22 and newer ship, and
  Orca's APIs. **No network by default**: the only socket the plugin can open is the OBS one, and
  only while `obsEnabled` is on.
- **OBS is hand-written, not a client library**: obs-websocket 5.x is a small JSON protocol
  (Hello → Identify → Identified, then numbered request/response). A well-known client would add a
  dependency, a reconnect policy and its own logging for ~200 lines of protocol we can read. The
  authentication is the documented `base64(sha256(base64(sha256(password + salt)) + challenge))`
  and is pinned to a vector computed outside the code, so a wrong implementation fails a test.
- **EN VIVO never waits for OBS**: the connection runs in the background after the layout work, so
  a stopped OBS cannot delay EN VIVO or fail it; the panel shows `error` and the guard goes on. A
  panic, in exchange, only acts over a connection that is already up — it never spends its seconds
  dialing. There is no automatic reconnect: toggle EN VIVO (or change an OBS setting) to retry.
- **The clean scene is optional; the safe scene is what matters**: on EN VIVO the guard switches to
  `obsLiveScene` only when you name one (an empty value keeps whatever OBS is showing, so a
  misconfigured guard never moves your program output), while on a leak `obsSafeScene` covers the
  screen and `PauseRecord` stops the recording from keeping the secret. Freezing the picture is done
  with the safe scene: obs-websocket 5.x has no freeze API and no way to pause a stream (see Limits).
- **Only what the guard paused is resumed**: `obsPauseRecordingOnPanic` sets `obsPaused` after a
  successful `PauseRecord`, and apagar sends `ResumeRecord` only then — unless
  `obsLeavePausedOnOff` says you want to resume it yourself. An OBS that is not recording is never
  touched: the request fails and the panel shows why.

## Limits

- Text typed **by hand** never passes `terminal.send`; the watcher only sees it after it is on
  screen, up to 1.5 s later, in the focused workspace, its first 5 terminals and the last 200 lines
  of each.
- The dictionary covers literal values from configured `.env` files of local workspaces only; a
  secret on an SSH host or in another format is only caught by the shape patterns.
- **`agent.tool.before` is enforced by Claude Code only**: with other agents the hook still runs
  and reports the call, but its result is ignored (per the agent SDK), so the `.env`/environment
  refusal is advisory there. It also covers local terminals only, not SSH or WSL sessions.
- Patterns are heuristics: a secret with an unexpected shape and not listed in a `.env` is not
  recognized. Conversely, a message that quotes a matching shape is redacted (fail-safe).
- Hiding a project is view-only: its workspaces, terminals and agents keep running; with no
  focused project, the Bots section stays visible because the plugin only has `project.setHidden`.
- The clean layout snapshots the focused workspace and the visible projects at the moment EN VIVO
  turns on. Projects created or shown later, or a workspace focus change during EN VIVO, are not
  hidden/renamed automatically; toggling EN VIVO off restores only what the guard wrote.
- `cleanLayout` and `cleanLayoutName` are read when EN VIVO turns on and on worker restart; changing
  them mid-session does not undo a layout already applied until EN VIVO is toggled off.
- The panic command is a shell command run with your account. It is off by default; only set it to
  something you trust.

### OBS (best-effort)

- **OBS is optional.** With `obsEnabled` off (the default) the guard never opens a socket and
  nothing in the panic path changes; the whole guard works exactly as before.
- **obs-websocket 5.x only.** The client sends `SetCurrentProgramScene`, `PauseRecord` and
  `ResumeRecord`, which exist in 5.x; the older 4.x names (`SetCurrentScene`, `PauseRecording`) are
  not handled. OBS 28+ ships 5.x.
- **There is no stream pause or freeze in the API.** obs-websocket 5.x cannot pause, delay or freeze
  a live stream; the guard covers the picture by switching to `obsSafeScene` and, if OBS is
  recording, pauses the recording. `obsStreamDelaySec` is a note for you, not a setting the guard
  writes: OBS's delay lives in OBS (Settings → Advanced) and is not exposed over the socket.
- A safe scene must exist in OBS with that exact name, otherwise OBS rejects the switch, the panel
  shows the reason and nothing else about the panic changes. Scene *items* are never touched, so a
  scene that embeds a window capture can still show the leaked content.
- **No reconnect**: a dropped or refused connection stays down until EN VIVO is toggled or an OBS
  setting changes. A panic over a down bridge does no OBS work at all.
- `PauseRecord` fails harmlessly when OBS is not recording; the pause is only remembered as the
  guard's when OBS accepted it, so apagar never resumes a recording it did not pause. A recording
  that was *already paused* before the leak is the one edge the guard cannot tell apart: OBS may
  accept the pause again, and apagar would resume it — set `obsLeavePausedOnOff` if you want the
  guard to never resume anything.
- The connection is plain `ws://` to the configured host: OBS's WebSocket server has no TLS. The
  password is stored in Orca's local plugin settings (readable by anything with access to this
  machine's Orca config) and is never written to logs, storage or the panel.
- Unit tests drive the bridge through a fake socket and the pure decisions; **the connected path
  against a real OBS is not covered by the suite** — a live OBS on the configured port is the only
  way to see it end to end.
