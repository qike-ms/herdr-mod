# Real-client smoke test

Manual check of the stock OpenCode TUI integration in a dedicated, disposable
Linux VM (preferred) or disposable OS profile. Match the pinned versions in
[README](../README.md), use an empty `HOME`/XDG profile with no host mounts or
credentials, and create only empty synthetic sessions. Do not enter prompts,
configure providers, or send any model request.

The recovery steps below, including `hc server stop` and `hc server start`, are
only for that dedicated disposable Linux VM/profile. Never run them on a shared
or production Herdr server/host, and never kill a Herdr holder process. The
automated isolated holder-loss test uses a throwaway loopback-only core and
kills only its own uniquely marked holder PID; that is test-harness behavior,
not part of this procedure.

## Procedure

Run repository install commands from the repository root:

```sh
opencode-session/install.sh --check
opencode-session/install.sh
```

Create two empty sessions through the supported OpenCode API, without prompts:

```sh
work="$HOME/opencode-smoke"
mkdir -p "$work"
cd "$work"

new_session() {
  opencode api session.create --data "$(python3 -c '
import json, sys
print(json.dumps({"title": sys.argv[1], "location": {"directory": sys.argv[2]}}))
' "$1" "$PWD")" |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["data"]["id"])'
}

A=$(new_session "Smoke Alpha")
B=$(new_session "Smoke Beta")
printf 'A=%s\nB=%s\n' "$A" "$B"
```

Launch the normal launcher with no arguments in a kept disposable Herdr terminal:

```sh
addr=$(hc --json run --bg --keep --no-notify --name opencode-smoke \
  --cwd "$PWD" -- "$HOME/.local/bin/herdr-opencode" |
  python3 -c 'import json, sys; print(json.load(sys.stdin)["address"])')
hc attach "$addr"
```

Wait for OpenCode Home, then detach with `ctrl+\` and confirm no resume labels:

```sh
check_terminal() {
  hc --json get "$addr" | python3 -c '
import json, sys
t = json.load(sys.stdin)
labels = {k: v for k, v in (t.get("labels") or {}).items() if k.startswith("herdr-resume.")}
expected = sys.argv[1]
if expected == "-":
    assert not labels, labels
else:
    assert labels.get("herdr-resume.session") == expected, labels
    assert labels.get("herdr-resume.agent"), labels
print(json.dumps({
    "state": t.get("state"), "pid": t.get("pid"),
    "title": t.get("title"), "labels": labels,
}, sort_keys=True))
' "$1"
}

check_terminal -
```

Attach again and use OpenCode's normal session picker (`ctrl+x l` by default):
both synthetic titles must be listed; type `Beta`, press `Enter`, and detach.
Verify the selected session and labels:

```sh
check_terminal "$B"
hc read "$addr" --lines 40
```

Expected: running terminal, title/screen shows `Smoke Beta`, and labels include
`herdr-resume.session=$B` plus a non-empty `herdr-resume.agent` (`opencode` if
the session has no agent).

### Recovery check (dedicated disposable Linux VM/profile only)

Trigger controlled terminal loss from the same disposable profile, then wait
for the kept terminal to recover:

```sh
hc server stop
hc server start
```

For the reboot variant, reboot only the disposable VM and reopen Herdr; live OS
reboot recovery is exploratory and not promised by the README. After recovery,
the terminal PID must change, while the session and labels stay on Beta:

```sh
check_terminal "$B"
hc read "$addr" --lines 40
```

For the second recovery, attach, use the picker to switch to `Alpha` (filter
`Alpha`, press `Enter`), detach, and verify `check_terminal "$A"`. Stop and start
the disposable Herdr core again (or reboot the disposable VM); after recovery,
`check_terminal "$A"` must show a new PID and labels pointing only to Alpha,
with Alpha visible on screen.

Finally attach and exit normally with `/exit` and `Enter`. Wait for the terminal
to finish, detach if needed, and verify cleanup:

```sh
check_terminal -
```

Expected: `state` is `finished` (or the pane shell prompt has returned) and no
`herdr-resume.*` labels remain. A later start or loss must not replay OpenCode.
