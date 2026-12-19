#!/usr/bin/env bash
# No real services, source modules or user config required. Run as non-root.
set -euo pipefail
umask 077
unset CDPATH
(( EUID != 0 )) || { echo 'run fixtures as a non-root user' >&2; exit 1; }
root=$(mktemp -d "${TMPDIR:-/tmp}/herdr-installer.XXXXXXXX")
trap 'rm -rf "$root"' EXIT
src=$root/source\ tree
logic=mods/system-status/logic.mjs
mkdir -p "$src/mods/system-status" "$root/bin"
cp "$(dirname "$0")/../install-collector.sh" "$src/"
printf '%s\n' 'import { v } from "./mods/system-status/logic.mjs"; console.log(v)' >"$src/collector.mjs"
echo 'export const v = 1' >"$src/$logic"
echo 'not installed' >"$src/mods/system-status/main.js"
node=$(node -p 'process.execPath')
ln -s "$node" "$root/bin/node"
# Use only stub managers, even when the test host has a manager for this OS.
cat >"$root/bin/stub" <<'SH'
#!/bin/bash
set -eu
case ${0##*/} in
  uname) echo "$fixture" ;;
  loginctl) test "$1" = show-user || exit 1; echo no ;;
  systemctl)
    test "$1" = --user || exit 1; shift
    case $1 in
      show)
        [[ $3 == Version ]] && exit 0
        [[ $3 == FragmentPath ]] || exit 1
        if [[ -f $root/path ]]; then cat "$root/path"; fi
        [[ ! -f $root/query-error ]] ;;
      is-enabled) test -e "$root/enabled" || exit 1; echo enabled ;;
      is-active) test -e "$root/active" ;;
      enable)
        echo "$HOME/.config/systemd/user/$3" >"$root/path"
        touch "$root/enabled" "$root/active"; echo "$*" >>"$root/log" ;;
      start|restart) touch "$root/active"; echo "$*" >>"$root/log" ;;
      daemon-reload) echo "$*" >>"$root/log" ;;
      *) exit 1 ;;
    esac ;;
  launchctl)
    case $1 in
      print)
        [[ $2 == gui/$EUID ]] && exit 0
        [[ $2 == gui/$EUID/org.herdr.system-status && -f $root/state ]] || exit 1
        if [[ -s $root/path ]]; then printf '\tpath = %s\n' "$(cat "$root/path")"; fi
        printf '\tstate = %s\n\t\tstate = active\n' "$(cat "$root/state")"
        [[ ! -f $root/query-error ]] ;;
      bootstrap)
        [[ $2 == gui/$EUID && -f $3 && ! -f $root/state ]] || exit 1
        echo "$3" >"$root/path"
        echo running >"$root/state"; echo "$*" >>"$root/log" ;;
      kickstart)
        [[ $# == 2 && $2 == gui/$EUID/org.herdr.system-status && -f $root/state ]] || exit 1
        echo running >"$root/state"; echo "$*" >>"$root/log" ;;
      *) exit 1 ;;
    esac ;;
esac
SH
chmod +x "$root/bin/stub"
for cmd in uname loginctl systemctl launchctl; do ln -s stub "$root/bin/$cmd"; done
# Check the real host before stubbing uname. Swift plutil on Linux has a different CLI.
if [[ $(uname -s) != Darwin ]]; then
  printf '#!/bin/sh\ncat\n' >"$root/bin/plutil"
  chmod +x "$root/bin/plutil"
fi
export root fixture
export PATH="$root/bin:$PATH"
run() { "$BASH" "$src/install-collector.sh" "$@"; }
reject() { if run "$@" >"$root/result" 2>&1; then echo 'expected preflight failure' >&2; exit 1; fi; }
for fixture in Linux Darwin; do
  export HOME="$root/$fixture home & <100%> \$test"
  app=$HOME/.local/share/herdr-system-status
  preferred=$HOME/.local/share/agent-node/current/bin/node
  mkdir -p "${preferred%/*}"
  rm -f "$root/active" "$root/enabled" "$root/path" "$root/state"
  : >"$root/log"
  run --check >"$root/result"
  grep -Fq "Node: $root/bin/node " "$root/result"
  printf '#!/bin/sh\necho v16.0.0\n' >"$preferred"
  chmod +x "$preferred"
  reject
  rm "$preferred"
  ln -s "$node" "$preferred"
  run --check >"$root/result"
  grep -Fq "Node: $preferred " "$root/result"
  [[ ! -d $app && ! -d $HOME/.cache && ! -s $root/log ]]
  ln -s "$root" "$app"
  reject
  rm "$app"
  run >"$root/result"
  [[ $("$node" "$app/collector.mjs") == 1 && $(find "$app" -type f | wc -l) -eq 2 ]]
  [[ -d $HOME/.cache/herdr-system-status && ! -e $HOME/.config/herdr-app ]]
  if [[ $fixture == Linux ]]; then
    service=$HOME/.config/systemd/user/herdr-system-status.service
    grep -q 'Linger is off' "$root/result"
    unit=$(sed -n '/^\[Unit\]$/,/^\[/p' "$service")
    grep -Fxq 'StartLimitIntervalSec=infinity' <<<"$unit"
    grep -Fxq 'StartLimitBurst=5' <<<"$unit"
    grep -Fxq 'StartLimitAction=none' <<<"$unit"
    settings=$(sed -n '/^\[Service\]$/,/^\[/p' "$service")
    grep -Fxq "ExecStart=\":${preferred//%/%%}\" \"${app//%/%%}/collector.mjs\"" <<<"$settings"
    grep -Fxq 'Restart=on-failure' <<<"$settings"
    grep -Fxq 'RestartSec=10s' <<<"$settings"
    grep -qx 'WantedBy=default.target' "$service"
    [[ $(cat "$root/log") == 'enable --now herdr-system-status.service' ]]
  else
    service=$HOME/Library/LaunchAgents/org.herdr.system-status.plist
    grep -Fq 'home &amp; &lt;100%&gt; $test/' "$service"
    grep -q '<key>RunAtLoad</key><true/>' "$service"
    grep -q '<key>KeepAlive</key><false/>' "$service"
    [[ $(cat "$root/log") == "bootstrap gui/$EUID $service" ]]
  fi
  "$node" -e '
    for (const p of process.argv.slice(1)) {
      const s = require("node:fs").lstatSync(p);
      if (s.uid !== process.getuid() || (s.mode & 0o777) !== (s.isDirectory() ? 0o700 : 0o600))
        throw Error("not private: " + p);
    }
  ' "$app" "$app/mods" "$app/mods/system-status" "$HOME/.cache/herdr-system-status" \
    "$app/collector.mjs" "$app/$logic" "$service"
  : >"$root/log"
  run >/dev/null
  [[ ! -s $root/log ]]
  # A managed file on disk is not enough to identify the active job.
  : >"$root/path"
  reject
  echo "$root/other" >"$root/path"
  reject
  echo "$service" >"$root/path"
  touch "$root/query-error"
  reject
  rm "$root/query-error"
  [[ ! -s $root/log ]]
  if [[ $fixture == Linux ]]; then
    rm "$root/active"
    run >/dev/null
    [[ $(cat "$root/log") == 'start herdr-system-status.service' ]]
  else
    for state in 'not running' exited; do
      echo "$state" >"$root/state"
      run --check >/dev/null
      [[ ! -s $root/log ]]
      run >/dev/null
      run >/dev/null
      [[ $(cat "$root/log") == "kickstart gui/$EUID/org.herdr.system-status" ]]
      : >"$root/log"
    done
    echo starting >"$root/state"
    run >/dev/null
    [[ ! -s $root/log ]]
    echo running >"$root/state"
  fi
  : >"$root/log"
  echo 'export const v = 2' >"$src/$logic"
  run --check >/dev/null
  [[ ! -s $root/log && $("$node" "$app/collector.mjs") == 1 ]]
  run >"$root/result"
  backup=$(sed -n 's/^Backup: //p' "$root/result")
  grep -qx 'export const v = 1' "$backup/logic.mjs"
  [[ $("$node" "$app/collector.mjs") == 2 ]]
  if [[ $fixture == Linux ]]; then
    [[ $(cat "$root/log") == 'restart herdr-system-status.service' ]]
  else
    [[ ! -s $root/log ]]
  fi
  : >"$root/log"
  rm "$preferred" # Force a definition change without changing either module.
  cp "$service" "$root/previous"
  run >"$root/result"
  backup=$(sed -n 's/^Backup: //p' "$root/result")
  cmp "$root/previous" "$backup/${service##*/}"
  grep -Fq "$root/bin/node" "$service"
  if [[ $fixture == Linux ]]; then
    [[ $(cat "$root/log") == $'daemon-reload\nrestart herdr-system-status.service' ]]
  else
    [[ ! -s $root/log ]]
  fi
  : >"$root/log"
  echo unrelated >"$service"
  reject
  [[ ! -s $root/log && $(cat "$service") == unrelated ]]
  echo 'export const v = 1' >"$src/$logic"
  echo "$fixture installer fixture passed"
done
