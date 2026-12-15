# Stream Guard

EN VIVO mode for Orca. While it is on, stream-guard:

- **applies a clean layout when EN VIVO turns on**: hides every project except the focused
  workspace's project and renames the focused workspace to `▶ stream` (configurable), before any
  leak happens;
- **redacts secrets in hooks** before text reaches a terminal (`terminal.send`) or an agent prompt
  (`agent.prompt.before`), and **refuses** agent tool calls that would read a `.env` or print the
  environment (`agent.tool.before`);
- **watches the newest terminal output** of the focused workspace every 1.5 s and, on a hit,
  panics: notification, red `⛔ FUGA` status bar item for 10 s, the project hidden, the workspace
  renamed `🔒 bloqueado`, and an optional shell command;
- **restores** the names and hidden state it changed — both from the clean layout and from a panic
  — when you turn EN VIVO off, but only where the value is still the one it wrote;
- remembers its state, snapshots, counters and last 20 incidents in `orca.storage`, and re-applies
  the clean layout and lock when its worker restarts.

The panel shows state, counters, the last 10 redactions (kind, surface, terminal, when — never the
value), what the clean layout hid/renamed separately from what a panic hid/renamed, the active
patterns and the guard's own limits.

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
| `cleanLayout` | boolean | `true` | On EN VIVO, hide every project except the focused workspace's and rename the focused workspace. |
| `cleanLayoutName` | string | `▶ stream` | Temporary name for the focused workspace on EN VIVO. Empty: no rename. |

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
  project, nothing is hidden rather than blanking the sidebar. It is applied once when EN VIVO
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
- **No new dependencies, no network, no `node_modules`**: only Node built-ins (`node:fs`,
  `node:path`, `node:child_process`) and Orca's APIs.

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
- Hiding a project is view-only: its workspaces, terminals and agents keep running.
- The clean layout snapshots the focused workspace and the visible projects at the moment EN VIVO
  turns on. Projects created or shown later, or a workspace focus change during EN VIVO, are not
  hidden/renamed automatically; toggling EN VIVO off restores only what the guard wrote.
- `cleanLayout` and `cleanLayoutName` are read when EN VIVO turns on and on worker restart; changing
  them mid-session does not undo a layout already applied until EN VIVO is toggled off.
- The panic command is a shell command run with your account. It is off by default; only set it to
  something you trust.
