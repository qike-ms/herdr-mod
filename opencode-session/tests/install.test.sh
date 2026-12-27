#!/usr/bin/env bash
# Synthetic fixtures only. Never touches the real HOME or real user config.
set -euo pipefail
umask 077
unset CDPATH HERDR_APP_HOME OPENCODE_CONFIG_DIR XDG_CONFIG_HOME XDG_DATA_HOME
(( EUID != 0 )) || { echo 'run fixtures as a non-root user' >&2; exit 1; }

root=$(mktemp -d "${TMPDIR:-/tmp}/herdr-opencode-install.XXXXXXXX")
trap 'rm -rf "$root"' EXIT

src="$root/source tree"
mkdir -p "$src/bin" "$src/tui/sub"
cp "$(dirname "$0")/../install.sh" "$src/install.sh"
cat >"$src/bin/herdr-opencode" <<'PY'
#!/usr/bin/env python3
import sys
print("synthetic-launcher:" + " ".join(sys.argv[1:]))
PY
chmod 755 "$src/bin/herdr-opencode"
printf 'export default function plugin() {}\n' >"$src/tui/plugin.js"
printf '{"name":"fixture","version":"1"}\n' >"$src/tui/package.json"
printf 'nested-v1\n' >"$src/tui/sub/extra.txt"
printf 'hidden-v1\n' >"$src/tui/.hidden"

home=$root/unused-home
mkdir -p "$home"
export HOME=$home

fail() { echo "test failed: $*" >&2; exit 1; }
run() { bash "$src/install.sh" "$@"; }
reject() {
  if run "$@" >"$root/result" 2>&1; then
    fail "expected failure: $*"
  fi
}
make_home() {
  local h="$root/$1"
  mkdir -p "$h"
  printf '%s\n' "$h"
}
use_home() {
  home=$1
  export HOME=$home
}
snap() {
  python3 - "$1" <<'PY'
import hashlib
import os
import stat
import sys

root = sys.argv[1]
for dirpath, dirnames, filenames in os.walk(root):
    dirnames.sort()
    filenames.sort()
    for name in dirnames + filenames:
        path = os.path.join(dirpath, name)
        rel = os.path.relpath(path, root)
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode):
            print("L %s -> %s" % (rel, os.readlink(path)))
        elif stat.S_ISDIR(st.st_mode):
            print("D %s %o" % (rel, st.st_mode & 0o777))
        elif stat.S_ISREG(st.st_mode):
            with open(path, "rb") as handle:
                digest = hashlib.sha256(handle.read()).hexdigest()
            print("F %s %o %s" % (rel, st.st_mode & 0o777, digest))
        else:
            print("O %s" % rel)
PY
}

# Fresh install, dry-run, idempotency, manual symlink invocation and rollback.
home="$root/"'home & <100%> $test'
mkdir -p "$home"
use_home "$home"
launcher=$home/.local/share/herdr-opencode/bin/herdr-opencode
link=$home/.local/bin/herdr-opencode
plugin=$home/.config/opencode/plugins/herdr-resume
marker=$home/.local/share/herdr-opencode/.herdr-opencode-managed
programs=$home/.config/herdr-app/programs.json

before=$(snap "$home")
run --check >"$root/out"
grep -Fq 'Dry run: no changes made.' "$root/out" || fail 'check missing dry-run notice'
[[ $(snap "$home") == "$before" ]] || fail '--check changed fresh HOME'

run >"$root/out"
[[ -f $launcher && ! -L $launcher && -x $launcher ]] || fail 'launcher missing or unsafe'
cmp "$src/bin/herdr-opencode" "$launcher" || fail 'launcher content mismatch'
[[ -L $link && $(readlink "$link") == "$launcher" ]] || fail 'manual link mismatch'
[[ $(cd / && "$link" hello world) == 'synthetic-launcher:hello world' ]] \
  || fail 'manual invocation through link failed'
diff -r "$src/tui" "$plugin" >/dev/null || fail 'plugin copy mismatch'
[[ -f $marker ]] || fail 'managed marker missing'
python3 - "$programs" "$launcher" <<'PY'
import json
import sys

path, launcher = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8") as handle:
    data = json.load(handle)
assert data == {"programs": {"opencode": {"run": [launcher]}}}, data
assert launcher.startswith("/"), launcher
PY
backup=$(sed -n 's/^Backup: //p' "$root/out")
[[ -n $backup && -d $backup && $backup == "$home/.local/share/herdr-opencode.backup."* ]] \
  || fail 'backup directory missing'
for key in managed launcher link plugin programs; do
  grep -Fxq "$key=absent" "$backup/manifest" || fail "fresh backup manifest missing $key"
done

after_install=$(snap "$home")
run --check >"$root/out"
grep -Fq 'Dry run: no changes made.' "$root/out" || fail 'installed check notice missing'
[[ $(snap "$home") == "$after_install" ]] || fail 'installed --check changed HOME'
run >"$root/out"
[[ $(snap "$home") == "$after_install" ]] || fail 'second install was not idempotent'
if grep -q '^Backup:' "$root/out"; then fail 'idempotent install created backup'; fi

run --rollback "$backup" >"$root/out"
[[ ! -e $launcher && ! -L $link && ! -e $plugin && ! -e $programs && ! -e $marker ]] \
  || fail 'rollback left installed files'
[[ ! -e $home/.local/share/herdr-opencode ]] || fail 'rollback left app directory'
after_rollback=$(snap "$home")
run --rollback "$backup" >"$root/out"
[[ $(snap "$home") == "$after_rollback" ]] || fail 'second rollback changed HOME'
run --uninstall >"$root/out"
[[ $(snap "$home") == "$after_rollback" ]] || fail 'uninstall after rollback changed HOME'

# Existing config merge, update backup, uninstall preserve and rollback.
home="$root/"'merge & <100%> $test'
mkdir -p "$home/.config/herdr-app" "$home/.config/opencode/plugins" "$home/.local/bin"
use_home "$home"
launcher=$home/.local/share/herdr-opencode/bin/herdr-opencode
link=$home/.local/bin/herdr-opencode
plugin=$home/.config/opencode/plugins/herdr-resume
marker=$home/.local/share/herdr-opencode/.herdr-opencode-managed
programs=$home/.config/herdr-app/programs.json
printf 'keep other plugin\n' >"$home/.config/opencode/plugins/other.js"
printf '#!/bin/sh\necho other\n' >"$home/.local/bin/other"
chmod 755 "$home/.local/bin/other"
cat >"$programs" <<'JSON'
{
    "programs": {
        "opencode": {"name": "My OpenCode", "icon": "icons/opencode.svg", "tint": true},
        "custom": {"name": "Custom", "run": ["custom-bin"]}
    },
    "shells": ["zsh", "bash"],
    "other": {"keep": [1, 2, 3], "unicode": "ok"}
}
JSON
cp -p "$programs" "$root/programs.original"
cp -p "$home/.config/opencode/plugins/other.js" "$root/other-plugin.original"
cp -p "$home/.local/bin/other" "$root/other-bin.original"

before=$(snap "$home")
run --check >"$root/out"
grep -Fq "Update: $programs" "$root/out" || fail 'merge check missed programs update'
grep -Fq "Update: $launcher" "$root/out" || fail 'merge check missed launcher update'
[[ $(snap "$home") == "$before" ]] || fail 'merge --check changed HOME'

run >"$root/out"
backup=$(sed -n 's/^Backup: //p' "$root/out")
grep -Fxq 'programs=present' "$backup/manifest" || fail 'merge backup missing programs'
grep -Fxq 'managed=absent' "$backup/manifest" || fail 'merge backup unexpected managed'
grep -Fxq 'launcher=absent' "$backup/manifest" || fail 'merge backup unexpected launcher'
cmp "$root/programs.original" "$backup/programs.json" || fail 'programs backup differs'
python3 - "$programs" "$launcher" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
assert data["programs"]["opencode"]["run"] == [sys.argv[2]], data
assert data["programs"]["opencode"]["name"] == "My OpenCode"
assert data["programs"]["opencode"]["icon"] == "icons/opencode.svg"
assert data["programs"]["opencode"]["tint"] is True
assert data["programs"]["custom"] == {"name": "Custom", "run": ["custom-bin"]}
assert data["shells"] == ["zsh", "bash"]
assert data["other"] == {"keep": [1, 2, 3], "unicode": "ok"}
PY
cmp "$root/other-plugin.original" "$home/.config/opencode/plugins/other.js" || fail 'other plugin changed'
cmp "$root/other-bin.original" "$home/.local/bin/other" || fail 'other binary changed'

cp -p "$launcher" "$root/launcher.v1"
cp -Rp "$plugin" "$root/plugin.v1"
cp -p "$programs" "$root/programs.v1"
printf 'hidden-v2\n' >"$src/tui/.hidden"
printf 'nested-v2\n' >"$src/tui/sub/extra.txt"
cat >"$src/bin/herdr-opencode" <<'PY'
#!/usr/bin/env python3
import sys
print("v2:" + " ".join(sys.argv[1:]))
PY
chmod 755 "$src/bin/herdr-opencode"
run >"$root/out"
backup2=$(sed -n 's/^Backup: //p' "$root/out")
[[ -n $backup2 && $backup2 != "$backup" && -d $backup2 ]] || fail 'update backup missing'
for key in managed launcher link plugin programs; do
  grep -Fxq "$key=present" "$backup2/manifest" || fail "update backup manifest missing $key"
done
cmp "$root/launcher.v1" "$backup2/launcher" || fail 'update backup launcher differs'
diff -r "$root/plugin.v1" "$backup2/plugin" >/dev/null || fail 'update backup plugin differs'
cmp "$root/programs.v1" "$backup2/programs.json" || fail 'update backup programs differs'
[[ $(cd / && "$link" arg) == 'v2:arg' ]] || fail 'updated launcher not active'
diff -r "$src/tui" "$plugin" >/dev/null || fail 'updated plugin mismatch'

run --rollback "$backup2" >"$root/out"
cmp "$root/launcher.v1" "$launcher" || fail 'rollback launcher differs'
diff -r "$root/plugin.v1" "$plugin" >/dev/null || fail 'rollback plugin differs'
[[ $(cd / && "$link" arg) == 'synthetic-launcher:arg' ]] || fail 'rollback link broken'
python3 - "$programs" "$launcher" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
assert data["programs"]["opencode"]["run"] == [sys.argv[2]], data
assert data["programs"]["opencode"]["name"] == "My OpenCode"
assert data["programs"]["custom"] == {"name": "Custom", "run": ["custom-bin"]}
assert data["shells"] == ["zsh", "bash"]
assert data["other"] == {"keep": [1, 2, 3], "unicode": "ok"}
PY

run --uninstall >"$root/out"
backup3=$(sed -n 's/^Backup: //p' "$root/out")
[[ ! -e $launcher && ! -L $link && ! -e $plugin && ! -e $marker ]] \
  || fail 'uninstall left managed files'
[[ ! -e $home/.local/share/herdr-opencode ]] || fail 'uninstall left app directory'
grep -Fxq 'managed=present' "$backup3/manifest" || fail 'uninstall backup missing managed'
for key in launcher link plugin programs; do
  grep -Fxq "$key=present" "$backup3/manifest" || fail "uninstall backup missing $key"
done
python3 - "$programs" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
assert data["programs"]["opencode"] == {
    "name": "My OpenCode",
    "icon": "icons/opencode.svg",
    "tint": True,
}, data
assert data["programs"]["custom"] == {"name": "Custom", "run": ["custom-bin"]}
assert data["shells"] == ["zsh", "bash"]
assert data["other"] == {"keep": [1, 2, 3], "unicode": "ok"}
PY
cmp "$root/other-plugin.original" "$home/.config/opencode/plugins/other.js" || fail 'uninstall changed other plugin'
cmp "$root/other-bin.original" "$home/.local/bin/other" || fail 'uninstall changed other binary'

after_uninstall=$(snap "$home")
run --uninstall >"$root/out"
[[ $(snap "$home") == "$after_uninstall" ]] || fail 'second uninstall changed HOME'
if grep -q '^Backup:' "$root/out"; then fail 'idempotent uninstall created backup'; fi

run --rollback "$backup3" >"$root/out"
[[ -x $launcher && -L $link && -d $plugin && -f $marker ]] \
  || fail 'rollback uninstall did not restore install'
cmp "$root/launcher.v1" "$launcher" || fail 'uninstall rollback launcher differs'
diff -r "$root/plugin.v1" "$plugin" >/dev/null || fail 'uninstall rollback plugin differs'
python3 - "$programs" "$launcher" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
assert data["programs"]["opencode"]["run"] == [sys.argv[2]], data
assert data["programs"]["opencode"]["name"] == "My OpenCode"
PY
after_restore=$(snap "$home")
run --rollback "$backup3" >"$root/out"
[[ $(snap "$home") == "$after_restore" ]] || fail 'second uninstall rollback changed HOME'
run --uninstall >/dev/null
[[ ! -e $launcher && ! -L $link && ! -e $plugin && ! -e $home/.local/share/herdr-opencode ]] \
  || fail 'final uninstall left managed files'

# Surgical rollback/uninstall: keep unrelated edits, refuse manual run edits.
home=$(make_home surgical)
use_home "$home"
mkdir -p "$home/.config/herdr-app"
launcher=$home/.local/share/herdr-opencode/bin/herdr-opencode
link=$home/.local/bin/herdr-opencode
plugin=$home/.config/opencode/plugins/herdr-resume
marker=$home/.local/share/herdr-opencode/.herdr-opencode-managed
programs=$home/.config/herdr-app/programs.json
cat >"$programs" <<'JSON'
{"programs":{"opencode":{"name":"Mine"},"custom":{"run":["other"]}},"keep":true}
JSON
run >"$root/out"
backup_fresh=$(sed -n 's/^Backup: //p' "$root/out")
python3 - "$programs" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
data["postInstall"] = True
data["programs"]["opencode"]["theme"] = "dark"
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(data, handle)
PY
run --rollback "$backup_fresh" >"$root/out"
[[ ! -e $launcher && ! -L $link && ! -e $plugin && ! -e $marker ]] \
  || fail 'fresh rollback with edits left managed files'
python3 - "$programs" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
assert data == {
    "programs": {"opencode": {"name": "Mine", "theme": "dark"}, "custom": {"run": ["other"]}},
    "keep": True,
    "postInstall": True,
}, data
PY

run >"$root/out"
cp -p "$launcher" "$root/surgical.launcher.v2"
cp -Rp "$plugin" "$root/surgical.plugin.v2"
printf '#!/usr/bin/env python3\nimport sys\nprint("v3:" + " ".join(sys.argv[1:]))\n' \
  >"$src/bin/herdr-opencode"
chmod 755 "$src/bin/herdr-opencode"
printf 'nested-v3\n' >"$src/tui/sub/extra.txt"
run >"$root/out"
backup_update=$(sed -n 's/^Backup: //p' "$root/out")
[[ $(cd / && "$link" arg) == 'v3:arg' ]] || fail 'v3 install not active'
python3 - "$programs" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
data["afterUpdate"] = {"added": True}
data["programs"]["opencode"]["name"] = "Renamed"
del data["programs"]["opencode"]["run"]
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(data, handle)
PY
run --rollback "$backup_update" >"$root/out"
cmp "$root/surgical.launcher.v2" "$launcher" || fail 'surgical update rollback launcher differs'
diff -r "$root/surgical.plugin.v2" "$plugin" >/dev/null || fail 'surgical update rollback plugin differs'
[[ $(cd / && "$link" arg) == 'v2:arg' ]] || fail 'surgical rollback link failed'
python3 - "$programs" "$launcher" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
assert data["programs"]["opencode"] == {
    "name": "Renamed",
    "theme": "dark",
    "run": [sys.argv[2]],
}, data
assert data["postInstall"] is True
assert data["afterUpdate"] == {"added": True}
assert data["keep"] is True
assert data["programs"]["custom"] == {"run": ["other"]}
PY

python3 - "$programs" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
data["beforeUninstall"] = [1, 2]
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(data, handle)
PY
run --uninstall >"$root/out"
backup_uninstall=$(sed -n 's/^Backup: //p' "$root/out")
[[ ! -e $launcher && ! -L $link && ! -e $plugin && ! -e $marker ]] \
  || fail 'surgical uninstall left managed files'
python3 - "$programs" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
assert data["programs"]["opencode"] == {"name": "Renamed", "theme": "dark"}, data
assert data["postInstall"] is True
assert data["afterUpdate"] == {"added": True}
assert data["beforeUninstall"] == [1, 2]
assert data["keep"] is True
PY
python3 - "$programs" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
data["afterUninstall"] = "keep me"
data["programs"]["opencode"]["run"] = ["other-tool"]
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(data, handle)
PY
before_conflict=$(snap "$home")
reject --rollback "$backup_uninstall"
[[ $(snap "$home") == "$before_conflict" ]] || fail 'conflicting rollback changed HOME'
[[ ! -e $launcher && ! -L $link && ! -e $plugin && ! -e $marker ]] \
  || fail 'conflicting rollback partially restored files'
python3 - "$programs" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
del data["programs"]["opencode"]["run"]
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(data, handle)
PY
run --rollback "$backup_uninstall" >"$root/out"
[[ -x $launcher && -L $link && -d $plugin && -f $marker ]] \
  || fail 'uninstall rollback with edits did not restore install'
python3 - "$programs" "$launcher" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
assert data["programs"]["opencode"]["run"] == [sys.argv[2]], data
assert data["programs"]["opencode"]["name"] == "Renamed"
assert data["afterUninstall"] == "keep me"
assert data["afterUpdate"] == {"added": True}
assert data["beforeUninstall"] == [1, 2]
assert data["postInstall"] is True
PY
cp -p "$programs" "$root/surgical.programs.installed"
python3 - "$programs" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
data["programs"]["opencode"]["run"] = ["manual-edit"]
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(data, handle)
PY
before_conflict=$(snap "$home")
reject --uninstall
[[ $(snap "$home") == "$before_conflict" ]] || fail 'conflicting uninstall changed HOME'
cp -p "$root/surgical.programs.installed" "$programs"

# Alternate roots are honored and must match when rolling back.
home=$(make_home overrides)
use_home "$home"
oapp="$root/override app"
oconf="$root/override config"
launcher=$home/.local/share/herdr-opencode/bin/herdr-opencode
link=$home/.local/bin/herdr-opencode
default_plugin=$home/.config/opencode/plugins/herdr-resume
default_programs=$home/.config/herdr-app/programs.json
export HERDR_APP_HOME=$oapp OPENCODE_CONFIG_DIR=$oconf
run --check >"$root/out"
grep -Fq "Update: $oapp/programs.json" "$root/out" || fail 'override check missed programs'
grep -Fq "Update: $oconf/plugins/herdr-resume" "$root/out" || fail 'override check missed plugin'
[[ ! -e $oapp && ! -e $oconf ]] || fail 'override --check created directories'
run >"$root/out"
backup_override=$(sed -n 's/^Backup: //p' "$root/out")
[[ -f $oapp/programs.json && -d $oconf/plugins/herdr-resume && -x $launcher && -L $link ]] \
  || fail 'override install paths missing'
[[ ! -e $default_plugin && ! -e $default_programs ]] || fail 'override install touched defaults'
[[ $(cd / && "$link" ov) == 'v3:ov' ]] || fail 'override link invocation failed'
python3 - "$oapp/programs.json" "$launcher" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
assert data == {"programs": {"opencode": {"run": [sys.argv[2]]}}}, data
PY
before_conflict=$(snap "$home")
if env -u HERDR_APP_HOME -u OPENCODE_CONFIG_DIR -u XDG_CONFIG_HOME HOME="$home" \
  bash "$src/install.sh" --rollback "$backup_override" >"$root/result" 2>&1; then
  fail 'rollback accepted mismatched override roots'
fi
grep -Fq 'different paths' "$root/result" || fail 'mismatched rollback error unclear'
[[ $(snap "$home") == "$before_conflict" ]] || fail 'mismatched rollback changed HOME'
[[ -f $oapp/programs.json && -d $oconf/plugins/herdr-resume ]] \
  || fail 'mismatched rollback touched override files'
run --rollback "$backup_override" >"$root/out"
[[ ! -e $launcher && ! -L $link && ! -e $oapp/programs.json && ! -e $oconf/plugins/herdr-resume ]] \
  || fail 'override rollback left managed files'
run >"$root/out"
run --uninstall >"$root/out"
[[ ! -e $launcher && ! -L $link && ! -e $oapp/programs.json && ! -e $oconf/plugins/herdr-resume ]] \
  || fail 'override uninstall left managed files'
[[ ! -e $default_plugin && ! -e $default_programs ]] || fail 'override uninstall touched defaults'
unset HERDR_APP_HOME OPENCODE_CONFIG_DIR

home=$(make_home overrides-xdg)
use_home "$home"
xconf="$root/xdg config"
pconf="$root/precedence config"
export XDG_CONFIG_HOME=$xconf OPENCODE_CONFIG_DIR=$pconf
run >"$root/out"
[[ -d $pconf/plugins/herdr-resume && ! -e $xconf/opencode/plugins/herdr-resume ]] \
  || fail 'OPENCODE_CONFIG_DIR did not take precedence'
[[ -f $home/.config/herdr-app/programs.json ]] || fail 'XDG test broke default Herdr app path'
run --uninstall >"$root/out"
[[ ! -e $pconf/plugins/herdr-resume ]] || fail 'precedence uninstall left plugin'
unset OPENCODE_CONFIG_DIR
run >"$root/out"
[[ -d $xconf/opencode/plugins/herdr-resume ]] || fail 'XDG_CONFIG_HOME not honored'
[[ ! -e $home/.config/opencode/plugins/herdr-resume ]] || fail 'XDG install touched default plugin path'
run --uninstall >"$root/out"
xuninstall=$(sed -n 's/^Backup: //p' "$root/out")
[[ ! -e $xconf/opencode/plugins/herdr-resume ]] || fail 'XDG uninstall left plugin'
run --rollback "$xuninstall" >"$root/out"
[[ -d $xconf/opencode/plugins/herdr-resume && -x $home/.local/bin/herdr-opencode ]] \
  || fail 'XDG rollback failed'
run --uninstall >"$root/out"
[[ ! -e $xconf/opencode/plugins/herdr-resume ]] || fail 'XDG final uninstall left plugin'
unset XDG_CONFIG_HOME

home=$(make_home bad-overrides)
use_home "$home"
before=$(snap "$home")
for spec in 'HERDR_APP_HOME=relative' 'OPENCODE_CONFIG_DIR=relative' \
  'XDG_CONFIG_HOME=relative' 'OPENCODE_CONFIG_DIR=/'; do
  var=${spec%%=*}; val=${spec#*=}
  if env "$var=$val" HOME="$home" bash "$src/install.sh" --check >"$root/result" 2>&1; then
    fail "invalid override accepted: $spec"
  fi
  grep -Fq "$var" "$root/result" || fail "invalid override error unclear: $spec"
  [[ $(snap "$home") == "$before" ]] || fail "invalid override changed HOME: $spec"
done
mkdir -p "$root/real-config"
ln -s "$root/real-config" "$root/link-config"
if OPENCODE_CONFIG_DIR="$root/link-config" bash "$src/install.sh" --check >"$root/result" 2>&1; then
  fail 'symlink override accepted'
fi
grep -Fq 'unsafe symlink' "$root/result" || fail 'symlink override error unclear'
[[ -z $(ls -A "$root/real-config") ]] || fail 'symlink override target changed'

# Unsafe conflicts must fail before touching anything.
home=$(make_home bad-json)
use_home "$home"
mkdir -p "$home/.config/herdr-app"
printf '{ bad' >"$home/.config/herdr-app/programs.json"
before=$(snap "$home")
reject --check
reject
[[ $(snap "$home") == "$before" ]] || fail 'invalid JSON conflict changed HOME'

home=$(make_home conflict-run)
use_home "$home"
mkdir -p "$home/.config/herdr-app"
printf '{"programs":{"opencode":{"run":["other-tool"]}},"keep":true}\n' >"$home/.config/herdr-app/programs.json"
before=$(snap "$home")
reject --check
reject
[[ $(snap "$home") == "$before" ]] || fail 'run conflict changed HOME'

home=$(make_home conflict-object)
use_home "$home"
mkdir -p "$home/.config/herdr-app"
printf '{"programs":{"opencode":"not-an-object"}}\n' >"$home/.config/herdr-app/programs.json"
before=$(snap "$home")
reject
[[ $(snap "$home") == "$before" ]] || fail 'object conflict changed HOME'

home=$(make_home conflict-duplicate)
use_home "$home"
mkdir -p "$home/.config/herdr-app"
printf '{"programs":{},"programs":{}}\n' >"$home/.config/herdr-app/programs.json"
before=$(snap "$home")
reject
[[ $(snap "$home") == "$before" ]] || fail 'duplicate key conflict changed HOME'

home=$(make_home unmanaged-plugin)
use_home "$home"
mkdir -p "$home/.config/opencode/plugins/herdr-resume"
printf 'user plugin\n' >"$home/.config/opencode/plugins/herdr-resume/user.js"
before=$(snap "$home")
reject --check
reject
[[ $(snap "$home") == "$before" ]] || fail 'unmanaged plugin conflict changed HOME'
reject --uninstall
[[ $(snap "$home") == "$before" ]] || fail 'unmanaged plugin uninstall changed HOME'

home=$(make_home unmanaged-link-file)
use_home "$home"
mkdir -p "$home/.local/bin"
printf 'keep\n' >"$home/.local/bin/herdr-opencode"
before=$(snap "$home")
reject --check
reject
[[ $(snap "$home") == "$before" ]] || fail 'unmanaged link file changed HOME'

home=$(make_home unmanaged-link-symlink)
use_home "$home"
mkdir -p "$home/.local/bin"
ln -s /bin/true "$home/.local/bin/herdr-opencode"
before=$(snap "$home")
reject
[[ $(snap "$home") == "$before" ]] || fail 'unmanaged link symlink changed HOME'

home=$(make_home unmanaged-launcher)
use_home "$home"
mkdir -p "$home/.local/share/herdr-opencode/bin"
printf 'custom launcher\n' >"$home/.local/share/herdr-opencode/bin/herdr-opencode"
before=$(snap "$home")
reject --check
reject
[[ $(snap "$home") == "$before" ]] || fail 'unmanaged launcher conflict changed HOME'

home=$(make_home symlink-programs)
use_home "$home"
mkdir -p "$home/.config/herdr-app"
printf '{"keep":1}\n' >"$root/outside-programs.json"
ln -s "$root/outside-programs.json" "$home/.config/herdr-app/programs.json"
before=$(snap "$home")
reject --check
reject
[[ $(snap "$home") == "$before" ]] || fail 'symlink programs conflict changed HOME'
grep -Fxq '{"keep":1}' "$root/outside-programs.json" || fail 'symlink target changed'

home=$(make_home symlink-plugins)
use_home "$home"
mkdir -p "$home/.config/opencode" "$root/outside-plugins"
ln -s "$root/outside-plugins" "$home/.config/opencode/plugins"
before=$(snap "$home")
reject
[[ $(snap "$home") == "$before" ]] || fail 'symlink parent conflict changed HOME'
[[ -z $(ls -A "$root/outside-plugins") ]] || fail 'symlink parent target changed'

badsrc="$root/bad source"
mkdir -p "$badsrc/tui" "$badsrc/bin"
cp "$src/install.sh" "$badsrc/install.sh"
printf 'plugin\n' >"$badsrc/tui/plugin.js"
home=$(make_home bad-source)
use_home "$home"
before=$(snap "$home")
if HOME="$home" bash "$badsrc/install.sh" >"$root/result" 2>&1; then
  fail 'missing source launcher accepted'
fi
[[ $(snap "$home") == "$before" ]] || fail 'bad source changed HOME'
cp "$src/bin/herdr-opencode" "$badsrc/bin/herdr-opencode"
chmod 755 "$badsrc/bin/herdr-opencode"
printf 'outside\n' >"$root/outside-file"
ln -s "$root/outside-file" "$badsrc/tui/link"
if HOME="$home" bash "$badsrc/install.sh" >"$root/result" 2>&1; then
  fail 'symlink source accepted'
fi
[[ $(snap "$home") == "$before" ]] || fail 'bad source symlink changed HOME'

home=$(make_home bad-backup)
use_home "$home"
mkdir -p "$root/incomplete-backup"
printf 'version=1\n' >"$root/incomplete-backup/manifest"
before=$(snap "$home")
reject --rollback "$root/incomplete-backup"
[[ $(snap "$home") == "$before" ]] || fail 'bad backup changed HOME'

echo 'installer fixture passed'
