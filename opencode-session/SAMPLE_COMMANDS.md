# OpenCode session resume sample commands

Run from the repository root on Linux with Python 3 installed. Use disposable
Herdr panes for launch checks. Placeholders such as `ses_...` and `t7` are not
real session or terminal identifiers.

## Check, install or update

```sh
opencode-session/install.sh --check
opencode-session/install.sh
```

`--check` makes no changes and fails on conflicts. Re-run the second command
after updating the checkout; it is idempotent and prints `Backup:` only when it
changes files or config. It sets `programs.opencode.run` only if absent or
already this launcher, and refuses an existing different or manually edited
`run`.

Optional custom roots must be absolute, not `/`, and safe (no symlinks). Export
them before every install, uninstall or rollback call:

```sh
# Change these absolute paths as needed; unset them to use defaults.
export HERDR_APP_HOME="$HOME/path/to/herdr-app"
export OPENCODE_CONFIG_DIR="$HOME/path/to/opencode"
```

Without overrides, the program config is `~/.config/herdr-app/programs.json`
and the plugin goes to `~/.config/opencode/plugins/herdr-resume/`.
`OPENCODE_CONFIG_DIR` takes precedence over `XDG_CONFIG_HOME`, which otherwise
puts the OpenCode config root at `$XDG_CONFIG_HOME/opencode`.

## Launch

Open a new disposable Herdr pane, then either use the Herdr + menu and choose
OpenCode, or run in an existing or kept local Herdr shell:

```sh
"$HOME/.local/bin/herdr-opencode"
```

Run it with no arguments; `--resume-session <id>` is reserved for Herdr
recovery. Bare `opencode` remains unchanged and does not use the integration.

## Verify labels on a disposable pane

With OpenCode running a session in the pane, find its address and read only its
resume labels from another terminal:

```sh
hc ls                                      # note the disposable pane's address
address=t7                                 # replace with that address
hc get "$address" --json | python3 -c '
import json, sys
labels = json.load(sys.stdin).get("labels") or {}
print({k: v for k, v in labels.items() if k.startswith("herdr-resume.")})
'
```

On a session, the output contains
`herdr-resume.session=ses_...` and `herdr-resume.agent=<agent or opencode>`.
Switch to another session and repeat: labels follow the route. Go to OpenCode
Home and repeat: the resume labels are cleared. Exit OpenCode normally and
repeat: labels stay cleared and the shell prompt returns.

Confirm the installed program entry (with `HERDR_APP_HOME` exported if used):

```sh
programs="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/programs.json"
python3 - "$programs" <<'PY'
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    print(json.load(f)["programs"]["opencode"].get("run"))
PY
```

The result is a one-item list containing the absolute path to
`.../.local/share/herdr-opencode/bin/herdr-opencode`.

In a separate disposable pane, check that bare OpenCode is still stock and
unintegrated:

```sh
command -v opencode
opencode --version
```

While that pane runs bare `opencode`, no `herdr-resume.*` labels appear.

Do not test recovery with `hc server stop`/`restart`, by killing a shared core
or by rebooting. Live OS reboot recovery is not promised yet; use the isolated
tests below.

## Roll back

```sh
opencode-session/install.sh --uninstall
```

Uninstall preserves OpenCode data, other programs, other plugins and unrelated
fields. It refuses if `programs.opencode.run` was manually changed. If custom
roots were used at install time, export the same values before uninstall and
rollback. To restore the managed state from a specific run, use its printed
backup path:

```sh
backup="$HOME/.local/share/herdr-opencode.backup.XXXXXX"  # replace with printed path
opencode-session/install.sh --rollback "$backup"
```

Rollback preserves unrelated later config edits, refuses conflicting `run`
edits, and refuses mismatched `HOME` or custom roots.

## Tests

Node 24 is required for the hook tests and Python 3 for the launcher tests;
run the installer test as non-root.

```sh
node --test opencode-session/tests/reporter.test.mjs
bash opencode-session/tests/install.test.sh
bash -n opencode-session/install.sh
python3 -B -m unittest discover -s opencode-session/tests -p 'test_*.py'
```
