# Optional Herdr system-status collector

Run these commands from the repository root **on each host that should collect**, as the user Herdr connects as. No sudo, package install or UI changes. The footer is installed separately with `system-status/install.sh`.

## Check, install or update

```sh
system-status/install-collector.sh --check
system-status/install-collector.sh
```

`--check` checks Node.js 18+, both modules, paths and the current user service manager, and reports proposed file changes without installing or starting anything. The installer prefers `~/.local/share/agent-node/current/bin/node`; otherwise it resolves `node` on `PATH` to its absolute executable. Rerun after replacing a version-specific Node installation.

Only `collector.mjs` and `mods/system-status/logic.mjs` are copied under `~/.local/share/herdr-system-status/`. Leave the relative paths intact. An update prints a `Backup:` directory for replaced files. Rerunning does not restart an unchanged running collector. The installer refuses unmanaged definitions and stops if it cannot verify the active systemd unit’s `FragmentPath` or loaded LaunchAgent’s `path` against the expected file.

- **Linux:** requires a running systemd user manager. The installer enables and starts `herdr-system-status.service` under `default.target`. With linger off, it normally starts at login and may stop after the last logout. For boot-time collection without login, ask the host administrator about linger. The installer reports, never changes, that setting.
- **macOS:** log into the graphical session first. The installer bootstraps `org.herdr.system-status` in `gui/$(id -u)`. The LaunchAgent starts when loaded and at each GUI login (`RunAtLoad=true`). It does not restart after exit (`KeepAlive=false`). Rerunning the installer kickstarts a loaded but stopped job without restarting a healthy one. Log out and back in to apply a new plist or update a running collector.

## Failure and recovery

The collector retries failed writes before exiting. If the sample is missing, invalid or more than 10 seconds old, the footer collects directly.

On Linux, systemd retries only on failure, after 10 seconds. The limit is **five starts per five-minute interval**, including the initial start and manual starts. If systemd blocks a retry, it does not automatically retry when the interval expires. After fixing the cause, clear the limit and start the unit manually:

```sh
systemctl --user reset-failed herdr-system-status.service &&
  systemctl --user start herdr-system-status.service
```

## Verify

Linux:

```sh
systemctl --user is-enabled herdr-system-status.service
systemctl --user status herdr-system-status.service
loginctl show-user "$(id -u)" -p Linger
```

macOS:

```sh
plutil -lint "$HOME/Library/LaunchAgents/org.herdr.system-status.plist"
launchctl print "gui/$(id -u)/org.herdr.system-status" | grep 'state ='
```

On either OS, wait a few seconds, then check the private sample. Repeat to see `timestamp` advance. The collector writes `~/.cache/herdr-system-status/metrics.json` about every two seconds.

```sh
node_bin="$HOME/.local/share/agent-node/current/bin/node"
[ -x "$node_bin" ] || node_bin=node
"$node_bin" -e '
  const m = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  console.log(m);
  if (m.version !== 1 || !Number.isFinite(m.timestamp) || Math.abs(Date.now() - m.timestamp) > 10000)
    throw Error("expected a fresh version 1 sample");
' "$HOME/.cache/herdr-system-status/metrics.json"
```

## Roll back an update

Use the exact `Backup:` directory printed by that update. It contains only replaced files, by basename. **Do not run the installer again from the newer checkout** unless you want to reapply the update.

```sh
backup="$HOME/.local/share/herdr-system-status.backup.XXXXXX"  # replace XXXXXX
app="$HOME/.local/share/herdr-system-status"
[ ! -f "$backup/logic.mjs" ] || cp "$backup/logic.mjs" "$app/mods/system-status/logic.mjs"
[ ! -f "$backup/collector.mjs" ] || cp "$backup/collector.mjs" "$app/collector.mjs"
```

Then restore the service definition if backed up and restart only the collector:

```sh
# Linux
unit=herdr-system-status.service
[ ! -f "$backup/$unit" ] || cp "$backup/$unit" "$HOME/.config/systemd/user/$unit"
systemctl --user daemon-reload
systemctl --user restart "$unit"
```

```sh
# macOS
label=org.herdr.system-status
plist="$HOME/Library/LaunchAgents/$label.plist"
launchctl bootout "gui/$(id -u)/$label"
[ ! -f "$backup/$label.plist" ] || cp "$backup/$label.plist" "$plist"
launchctl bootstrap "gui/$(id -u)" "$plist"
```

## Remove the collector

Run only the block for your OS, after confirming the definition belongs to this installer.

```sh
# Linux
systemctl --user disable --now herdr-system-status.service &&
  rm "$HOME/.config/systemd/user/herdr-system-status.service" &&
  systemctl --user daemon-reload
```

```sh
# macOS
launchctl bootout "gui/$(id -u)/org.herdr.system-status" &&
  rm "$HOME/Library/LaunchAgents/org.herdr.system-status.plist"
```

After the service is stopped and removed, optionally delete its code and last sample. Backups and UI files are left alone.

```sh
app="$HOME/.local/share/herdr-system-status"
cache="$HOME/.cache/herdr-system-status"
rm -f "$app/collector.mjs" "$app/mods/system-status/logic.mjs" "$cache/metrics.json"
rmdir "$app/mods/system-status" "$app/mods" "$app" "$cache"  # only if empty
```
