# Herdr OpenCode session TUI reporter

Self-contained OpenCode v2 TUI plugin. `opencode-session/install.sh` installs
it to `<OpenCode config root>/plugins/herdr-resume/`, where the config root is
`$OPENCODE_CONFIG_DIR` when set, otherwise `$XDG_CONFIG_HOME/opencode`, otherwise
`~/.config/opencode`. If copying manually, use the same config root.

It observes the selected OpenCode route and sends only newline-delimited JSON
over the private Unix stream socket named by `HERDR_OPENCODE_SOCKET`:

```json
{"type":"session","id":"ses_..."}
{"type":"home"}
```

Missing, relative, control-character, or too-long (`>107` UTF-8 bytes) socket
paths make the plugin a no-op without registering a slot. The plugin never
reads OpenCode client data, storage, session metadata, prompts, or terminal
credentials. The launcher owns the socket, resume records, and exit clearing.

The stream stays open, consecutive duplicate reportable routes are coalesced,
and `plugin`/malformed routes are ignored. Connection failures and stalled
connects (1 second default timeout) are swallowed; the reporter reconnects with
100–1000 ms backoff and resends the current route on each connect. A route change
before a connection is established replaces the pending route, so a transient
startup route cannot clear a confirmed record or leave it stale. Cleanup is
idempotent, closes the stream, emits no exit event, and a new hot reload
generation retires the previous one before it can write stale events.

OpenCode's `app` slot only mounts after plugin startup resolution. The adapter
uses a Solid `createEffect` inside the slot because `router.current()` is
reactive only inside a computation. Optimistic session IDs are reported as soon
as the route changes; shutdown has no separate API reason, so cleanup is one
event-free path for dispose and shutdown. The plugin sees only the selected
route: OpenCode resolves existing `--session` startup before mounting the slot,
so its first report is that session. The plugin cannot inspect launcher resume
records or CLI arguments; if OpenCode selects `home` (for example a missing
session ID), `{"type":"home"}` is the selected route and is reported as such.

Run the synthetic socket tests with Node 24 builtins only:

```sh
node --test opencode-session/tests/reporter.test.mjs
```
