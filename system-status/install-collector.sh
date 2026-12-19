#!/usr/bin/env bash
# Install just the optional, per-user Herdr system-status collector.
set -euo pipefail
umask 077
unset CDPATH

die() { echo "error: $*" >&2; exit 1; }
check=0
case "$#:${1:-}" in
  0:) ;;
  1:--check) check=1 ;;
  *) die 'usage: install-collector.sh [--check]' ;;
esac
(( EUID != 0 )) || die 'run as the collecting user, not root'
[[ ${HOME:-} == /* && $HOME != / && -d $HOME && -O $HOME ]] || die 'expected an owned, absolute HOME'
src=$(cd "$(dirname "$0")" && pwd -P)
app=$HOME/.local/share/herdr-system-status
cache=$HOME/.cache/herdr-system-status
logic=mods/system-status/logic.mjs

# Keep the stable current link, not the versioned binary behind it. Resolve
# PATH shims through Node itself so a service never needs a shell profile.
node=$HOME/.local/share/agent-node/current/bin/node
if [[ ! -x $node ]]; then
  candidate=$(type -P node) || die 'Node.js 18+ required'
  node=$("$candidate" -p 'process.execPath') || die 'cannot resolve Node.js'
  # Preserve direct absolute symlinks (e.g. Homebrew), but not shell shims.
  if [[ $candidate == /* && $candidate -ef $node ]]; then node=$candidate; fi
fi
[[ $node == /* && -f $node && -x $node ]] || die 'expected an absolute Node.js executable'
[[ $HOME$node != *[[:cntrl:]]* ]] || die 'control character in path'
version=$("$node" --version)
[[ $version =~ ^v([0-9]+)\. && ${BASH_REMATCH[1]} -ge 18 ]] || die "Node.js 18+ required (found $version)"
for file in collector.mjs "$logic"; do
  [[ -f $src/$file && ! -L $src/$file ]] || die "missing or unsafe source: $src/$file"
  "$node" --check "$src/$file"
done
echo "Node: $node ($version)"

# Unit files use C quoting and % specifiers; the ':' prefix disables $ expansion.
unit_arg() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g'; }
xml() { printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'; }
marker='Managed by Herdr install-collector.sh'
os=$(uname -s)
case $os in
  Linux)
    name=herdr-system-status.service
    dir=$HOME/.config/systemd/user
    service=$dir/$name
    parents=("$HOME/.config" "$HOME/.config/systemd" "$dir")
    definition=$(cat <<EOF
# $marker
[Unit]
Description=Herdr system-status collector
StartLimitIntervalSec=infinity
StartLimitBurst=5
StartLimitAction=none

[Service]
ExecStart=":$(unit_arg "$node")" "$(unit_arg "$app/collector.mjs")"
Restart=on-failure
RestartSec=10s
UMask=0077

[Install]
WantedBy=default.target
EOF
)
    ;;
  Darwin)
    name=org.herdr.system-status
    domain=gui/$EUID
    dir=$HOME/Library/LaunchAgents
    service=$dir/$name.plist
    parents=("$HOME/Library" "$dir")
    definition=$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<!-- $marker -->
<dict>
  <key>Label</key><string>$name</string>
  <key>ProgramArguments</key>
  <array><string>$(xml "$node")</string><string>$(xml "$app/collector.mjs")</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
</dict>
</plist>
EOF
)
    printf '%s\n' "$definition" | plutil -lint - >/dev/null || die 'invalid LaunchAgent plist'
    ;;
  *) die "unsupported OS: $os" ;;
esac

# Check all destinations before writing or interrupting an existing collector.
private=("$app" "$app/mods" "$app/mods/system-status" "$cache")
for path in "$HOME/.local" "$HOME/.local/share" "$HOME/.cache" "${parents[@]}" "${private[@]}"; do
  [[ ! -L $path && ( ! -e $path || ( -d $path && -O $path && -w $path && -x $path ) ) ]] || die "unsafe directory: $path"
done
emit() {
  case $1 in
    "$service") printf '%s\n' "$definition" ;;
    *) cat "$src/${1#"$app/"}" ;;
  esac
}
changes=()
reload=0
for path in "$app/collector.mjs" "$app/$logic" "$service"; do
  [[ ! -L $path && ( ! -e $path || ( -f $path && -O $path && -r $path ) ) ]] || die "unsafe file: $path"
  if [[ -f $path ]]; then
    if [[ $path == "$service" ]]; then
      grep -Fq "$marker" "$service" || die "refusing to replace unmanaged $service"
    fi
    if emit "$path" | cmp -s - "$path"; then continue; fi
  fi
  changes+=("$path")
  if [[ $path == "$service" ]]; then reload=1; fi
  echo "Update: $path"
done
changed=${#changes[@]}
if [[ $os == Linux ]]; then
  systemctl --user show -p Version >/dev/null || die 'systemd user manager unavailable'
  active=0
  if systemctl --user is-active --quiet "$name"; then active=1; fi
  fragment=$(systemctl --user show -p FragmentPath --value "$name" 2>/dev/null) || fragment=''
  [[ -z $fragment || $fragment == "$service" ]] || die "another unit provides $name: $fragment"
  if (( active )); then
    [[ $fragment == "$service" && -f $service ]] || die "cannot verify active $name FragmentPath"
  fi
  enabled=$(systemctl --user is-enabled "$name" 2>/dev/null || :)
  [[ $enabled != masked* ]] || die "$name is masked"
  linger=$(loginctl show-user "$EUID" -p Linger --value 2>/dev/null || :)
  case $linger in
    no) echo 'Linger is off: collection may stop after logout and will not start at boot before login.' ;;
    yes) echo 'Linger is on.' ;;
    *) echo 'Linger status unavailable.' ;;
  esac
  echo "$name: active=$active, changed files=$changed"
else
  launchctl print "$domain" >/dev/null || die "log in to the macOS GUI first ($domain)"
  loaded=0
  stopped=0
  if job=$(launchctl print "$domain/$name" 2>/dev/null | sed -En '/^[[:space:]]*(path|state) = /p'); then
    path=$(sed -n 's/^[[:space:]]*path = //p' <<<"$job")
    [[ $path == "$service" && -f $service ]] || die "cannot verify loaded $name path: $path"
    loaded=1
    # Later state lines can describe coalitions. Only recover a known stopped job.
    state=$(sed -n 's/^[[:space:]]*state = //p' <<<"$job")
    case ${state%%$'\n'*} in
      'not running'|exited|stopped) stopped=1 ;;
    esac
  elif [[ -n $job ]]; then
    die "cannot verify loaded $name"
  fi
  echo "$name: loaded=$loaded, stopped=$stopped, changed files=$changed"
fi
if (( check )); then echo 'Dry run: no changes made.'; exit 0; fi

mkdir -p "$dir" "$app/mods/system-status" "$cache"
chmod 700 "${private[@]}"
if (( changed )); then
  backup=''
  for path in "${changes[@]}"; do
    [[ -f $path ]] || continue
    if [[ -z $backup ]]; then
      backup=$(mktemp -d "$app.backup.XXXXXX")
      echo "Backup: $backup"
    fi
    cat "$path" >"$backup/${path##*/}"
  done
  tmp=''
  trap 'if [[ -n $tmp ]]; then rm -f "$tmp"; fi' EXIT
  for path in "${changes[@]}"; do
    tmp=$(mktemp "$path.tmp.XXXXXX")
    emit "$path" >"$tmp"
    mv -f "$tmp" "$path"
    tmp=''
  done
fi

if [[ $os == Linux ]]; then
  if [[ $enabled != enabled ]]; then
    systemctl --user enable --now "$name"  # enable also reloads the unit database
  elif (( reload )); then
    systemctl --user daemon-reload
  fi
  if (( active && changed )); then
    systemctl --user restart "$name"
  elif (( !active )) && [[ $enabled == enabled ]]; then
    systemctl --user start "$name"
  fi
elif (( !loaded )); then
  launchctl bootstrap "$domain" "$service"
else
  if (( stopped )); then launchctl kickstart "$domain/$name"; fi
  if (( reload || (changed && !stopped) )); then
    echo 'Log out and back in to apply the update to the loaded agent.'
  fi
fi
echo "Installed $name; samples: $cache/metrics.json (version 1)"
