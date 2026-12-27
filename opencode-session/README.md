# OpenCode session labels and resume

Run local interactive OpenCode in Herdr with terminal labels
`herdr-resume.agent` and `herdr-resume.session` plus a native OSC 7577 resume
report. Launch from the Herdr + menu or with `~/.local/bin/herdr-opencode`.
Bare `opencode` is unchanged.

Verified baseline: Linux, OpenCode 2.6.7, Herdr Core 0.1.23 and Herdr App
0.1.21. No daemon or database. Only local interactive OpenCode with no extra
arguments is supported.

## Components

| Component | Responsibility |
|---|---|
| Launcher (`bin/herdr-opencode`, Python 3 stdlib) | Starts `opencode` in the same terminal and directory with no arguments (the internal `--resume-session <id>` path is only for Herdr recovery). Owns the private per-launch Unix socket, both labels, and the signed OSC 7577 report. Captures `OSC7577_TOKEN` and removes it from every child. |
| Minimal TUI hook (`tui/`, installed as `herdr-resume`) | Reports only the selected route over `HERDR_OPENCODE_SOCKET`: newline JSON `{"type":"session","id":"ses_..."}` or `{"type":"home"}`. Reads no prompts, credentials, session storage or client data. |

On a validated session route, the launcher sets `herdr-resume.session` to the
session ID and `herdr-resume.agent` to the session's agent name (fallback
`opencode`), then emits the kept-terminal resume report. Home and normal exit
clear both labels and the OSC record; host loss (SIGHUP/SIGTERM) or other
signal death preserves them for Herdr recovery.

The launcher checks sessions with bounded `opencode api session.get` calls and
never creates a missing session. On recovery, transient lookup errors retry
within a 12-second grace window (8-second attempt timeout). A valid exact
session starts `opencode --session <id>`; an invalid, missing or timed-out
session falls back to a fresh Home launch and clears stale state.

## Install

Requires Python 3. Run from the repository root:

```sh
opencode-session/install.sh --check
opencode-session/install.sh
```

`--check` is a no-change dry run. A real install copies:

- launcher to `~/.local/share/herdr-opencode/bin/herdr-opencode`
- symlink to `~/.local/bin/herdr-opencode`
- managed marker `~/.local/share/herdr-opencode/.herdr-opencode-managed`
- TUI hook to `<OpenCode config root>/plugins/herdr-resume/`

The OpenCode config root is `$OPENCODE_CONFIG_DIR` when set, otherwise
`$XDG_CONFIG_HOME/opencode`, otherwise `~/.config/opencode`.
`HERDR_APP_HOME` overrides the Herdr app config root; otherwise it is
`~/.config/herdr-app`. The program config is `<Herdr app root>/programs.json`.
Custom roots must be absolute paths other than `/` with safe, non-symlink
parents. The launcher, symlink and backups stay under `$HOME`.

The installer sets `programs.opencode.run` to the absolute launcher path only
if `run` is absent or already equals that path. Other fields and programs are
preserved. Invalid JSON, duplicate keys, a different existing `run` (including
a manual edit), symlinks or unmanaged paths stop changes. Re-running is
idempotent; a changing run prints a `Backup:` directory. Backups record `HOME`
and the app/config roots; rollback requires the same roots.

Future + menu launches use `programs.opencode.run`. Existing shells, including
kept recovery shells, are not rewired: run `~/.local/bin/herdr-opencode` in a
local Herdr terminal to use the integration there. Bare `opencode` remains
stock OpenCode and gets no labels or resume reporting.

## Verify on a disposable pane

Copy-pasteable commands are in [SAMPLE_COMMANDS.md](SAMPLE_COMMANDS.md).

1. Run `--check`, install, and open a new disposable Herdr pane.
2. Launch from the + menu or run `~/.local/bin/herdr-opencode`; select a session.
3. Inspect labels with `hc get <address> --json`: `herdr-resume.session=ses_...`
   and `herdr-resume.agent=<agent or opencode>` are present.
4. Switch sessions, then go to Home: labels follow the route and clear on Home.
5. Exit OpenCode normally: the shell returns and both labels are gone.
6. In a separate disposable pane, bare `opencode` shows no `herdr-resume.*` labels.

Do not test recovery by stopping a shared Herdr server, killing terminals or
rebooting. Live OS reboot recovery is not promised yet; use the isolated tests
below for validation and failure-path coverage. The destructive recovery smoke
steps are documented separately for a dedicated disposable Linux VM/profile in
[SMOKE.md](tests/SMOKE.md); never run them on a shared or production host.

## Limitations

- Verified only on the pinned Linux versions above. Other OpenCode, Herdr Core
  or Herdr App versions are unverified.
- The launcher accepts no OpenCode arguments; any extra argument (other than the
  reserved internal `--resume-session <id>`) is rejected. Remote, server/headless
  and non-interactive modes are unsupported. Select sessions and Home in the
  OpenCode TUI; bare `opencode` still works directly without integration.
- Labels and OSC reporting require a local Herdr terminal with the needed
  environment (`HC_TERMINAL_ID`, `OSC7577_TOKEN`). Launches outside Herdr still
  run OpenCode but do not report labels or resume state.
- The hook sees only OpenCode's selected route. If OpenCode selects Home (for
  example for a missing session), Home is reported and resume state is cleared.
- Recovery requires a kept terminal, Herdr's OSC 7577 support, a valid existing
  session and an intact install. Invalid or timed-out recovery falls back to a
  fresh Home launch without creating a session. Normal exit or kill is not
  resumed by Herdr, and live OS reboot recovery is not promised yet.
- No daemon or database runs in the background. Runtime state lives in the
  launcher process, its per-launch private socket under `XDG_RUNTIME_DIR` or a
  temporary directory, Herdr terminal labels and the OSC 7577 record. The
  socket is removed on exit; installer backups remain until removed.

## Security

- The launcher captures `OSC7577_TOKEN` before starting anything and removes it
  from every child, including `hc` and `opencode api` helpers. It never writes
  the token to labels, the socket, backups or output; only the launcher signs
  OSC 7577 frames in memory.
- The socket lives in a private `0700` directory with mode `0600` and a path of
  at most 107 UTF-8 bytes. On Linux, accepted peers must be the foreground
  direct child via `SO_PEERCRED`. Events are bounded 512-byte newline JSON with
  strict schema and session-ID validation, or Home only. Malformed input closes
  the stream; no executable or command text is accepted from IPC or labels.
- Validation and label helpers run with bounded time and output, using the
  sanitized environment; their output is never forwarded. Recovery uses the
  fixed absolute launcher path with `--resume-session`, a validated session ID
  and the installed launcher's own terminal (`HC_TERMINAL_ID`) only.
- The TUI hook reads only `HERDR_OPENCODE_SOCKET` and the selected route. It is a
  no-op with a missing or invalid socket path and does not touch prompts,
  credentials, terminal data, client objects or storage.
- The installer runs without root, validates paths, ownership and custom roots,
  refuses unsafe symlinks and unmanaged destinations, and keeps its backup
  directory private.

## Rollback

```sh
opencode-session/install.sh --uninstall
opencode-session/install.sh --rollback /absolute/path/printed/after/Backup:
```

If install used custom roots, export the same `HERDR_APP_HOME`,
`OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME` before uninstall or rollback;
rollback refuses backups whose recorded `HOME` or roots differ.

`--uninstall` removes only managed files and removes `programs.opencode.run`
only when it still equals this launcher; a manually changed `run` makes it
refuse rather than overwrite. It preserves OpenCode data, other programs, other
plugins and unrelated fields, and prints a backup when it changes anything.
`--rollback` restores the managed files and managed `programs.opencode.run`
presence from the named backup while preserving unrelated later edits; it
refuses conflicting `run` edits, mismatched roots, and unmanaged or unsafe
paths. Both commands are idempotent and run as the installing user, never root.
Restart OpenCode or open a new pane to pick up restored launcher config;
running sessions are not restarted.

## Tests

Node 24 is needed for the hook tests and Python 3 for the launcher tests; run
the install test as a non-root user. Fixtures use temporary homes, synthetic
sockets and fake commands, not real user data.

```sh
node --test opencode-session/tests/reporter.test.mjs
bash opencode-session/tests/install.test.sh
bash -n opencode-session/install.sh
python3 -B -m unittest discover -s opencode-session/tests -p 'test_*.py'
```

See the [reporter tests](tests/reporter.test.mjs),
[installer tests](tests/install.test.sh),
[launcher tests](tests/test_launcher.py),
[manual smoke test](tests/SMOKE.md) (dedicated disposable Linux VM/profile
only), and [CI checks](../.github/workflows/checks.yml).

## Sources

- Local: [launcher](bin/herdr-opencode), [installer](install.sh),
  [TUI hook contract](tui/README.md), [sample commands](SAMPLE_COMMANDS.md),
  [manual smoke test](tests/SMOKE.md) (dedicated disposable Linux VM/profile
  only).
- Upstream: [OpenCode v2.6.7](https://github.com/anomalyco/opencode/releases/tag/v2.6.7),
  [OpenCode plugin docs](https://opencode.ai/docs/plugins/),
  [Herdr Core v0.1.23](https://github.com/herdrdev/herdr-core/releases/tag/v0.1.23),
  [OSC 7577 protocol](https://github.com/herdrdev/herdr-core/blob/v0.1.23/crates/herdr-core/src/resume/protocol.rs),
  [Herdr App v0.1.21](https://github.com/herdrdev/herdr-app/releases/tag/v0.1.21).
