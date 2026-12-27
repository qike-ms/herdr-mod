#!/usr/bin/env bash
# Opt-in installer for the OpenCode-first Herdr session integration.
# Usage: install.sh [--check | --uninstall | --rollback BACKUP_DIR]
set -euo pipefail
umask 077
unset CDPATH

die() { echo "error: $*" >&2; exit 1; }
usage() { die 'usage: install.sh [--check | --uninstall | --rollback BACKUP_DIR]'; }

(( EUID != 0 )) || die 'run as the installing user, not root'
[[ ${HOME:-} == /* && $HOME != / && -d $HOME && -O $HOME ]] || die 'expected an owned, absolute HOME'
home=${HOME%/}
[[ -n $home && $home != / && $home != *[[:cntrl:]]* ]] || die 'expected an owned, absolute HOME without control characters'
command -v python3 >/dev/null 2>&1 || die 'python3 required'

check=0
action=install
backup_arg=''
case $# in
  0) ;;
  1)
    case $1 in
      --check) check=1 ;;
      --uninstall) action=uninstall ;;
      *) usage ;;
    esac
    ;;
  2)
    [[ $1 == --rollback && -n $2 ]] || usage
    backup_arg=$2
    action=rollback
    ;;
  *) usage ;;
esac

src=$(cd "$(dirname "$0")" && pwd -P) || die 'cannot locate source directory'
app=$home/.local/share/herdr-opencode
bindir=$app/bin
launcher=$bindir/herdr-opencode
marker=$app/.herdr-opencode-managed
marker_text='herdr-opencode managed v1'
linkdir=$home/.local/bin
link=$linkdir/herdr-opencode

resolve_override() {
  local name=$1 value=$2
  [[ $value == /* && $value != / && $value != *[[:cntrl:]]* ]] \
    || die "$name must be an absolute path other than /"
  value=${value%/}
  [[ -n $value && $value != / ]] || die "$name must be an absolute path other than /"
  resolved_override=$value
}
if [[ -n ${HERDR_APP_HOME:-} ]]; then
  resolve_override HERDR_APP_HOME "$HERDR_APP_HOME"
  app_home=$resolved_override
else
  app_home=$home/.config/herdr-app
fi
if [[ -n ${OPENCODE_CONFIG_DIR:-} ]]; then
  resolve_override OPENCODE_CONFIG_DIR "$OPENCODE_CONFIG_DIR"
  config_root=$resolved_override
elif [[ -n ${XDG_CONFIG_HOME:-} ]]; then
  resolve_override XDG_CONFIG_HOME "$XDG_CONFIG_HOME"
  config_root=$resolved_override/opencode
else
  config_root=$home/.config/opencode
fi
plugins=$config_root/plugins
plugin=$plugins/herdr-resume
programs=$app_home/programs.json

tmp=''
stage=''
old=''
backup=''
marker_ok=0
marker_present=0
launcher_present=0
plugin_present=0
link_present=0
programs_present=0
programs_state=unchanged
programs_action=install

cleanup() {
  if [[ -n $tmp ]]; then rm -rf "$tmp" 2>/dev/null || true; fi
  if [[ -n $stage ]]; then rm -rf "$stage" 2>/dev/null || true; fi
  if [[ -n $old && -d $plugin && ! -L $plugin ]]; then rm -rf "$old" 2>/dev/null || true; fi
}
trap cleanup EXIT

check_dirs() {
  local path dir
  for path in "$@"; do
    [[ $path == /* && $path != / ]] || die "unsafe path: $path"
    if [[ -L $path ]]; then die "unsafe symlink: $path"; fi
    if [[ -e $path ]]; then
      [[ -d $path && -O $path && -w $path && -x $path ]] || die "unsafe directory: $path"
      dir=${path%/*}; [[ -n $dir ]] || dir=/
    else
      dir=${path%/*}; [[ -n $dir ]] || dir=/
      while [[ $dir != / && ! -e $dir && ! -L $dir ]]; do
        dir=${dir%/*}; [[ -n $dir ]] || dir=/
      done
      [[ -d $dir && ! -L $dir && -w $dir && -x $dir ]] || die "unsafe parent directory: $dir"
    fi
    while [[ $dir != / ]]; do
      if [[ -L $dir ]]; then die "unsafe symlink: $dir"; fi
      [[ -d $dir && -x $dir ]] || die "unsafe parent directory: $dir"
      dir=${dir%/*}; [[ -n $dir ]] || dir=/
    done
  done
}

check_tree_safe() {
  local path=$1 bad
  bad=$(find "$path" ! -type f ! -type d -print)
  [[ -z $bad ]] || die "unsafe entry in $path: $bad"
}

inspect_marker() {
  local value
  marker_ok=0
  if [[ -e $marker || -L $marker ]]; then
    [[ ! -L $marker && -f $marker && -O $marker && -r $marker ]] || die "unsafe managed marker: $marker"
    value=$(cat "$marker") || die "cannot read managed marker: $marker"
    [[ $value == "$marker_text" ]] || die "unrecognized managed marker: $marker"
    marker_ok=1
  fi
}

scan_state() {
  local target
  inspect_marker
  marker_present=$marker_ok
  launcher_present=0
  if [[ -e $launcher || -L $launcher ]]; then
    [[ ! -L $launcher && -f $launcher && -O $launcher && -r $launcher ]] || die "unsafe launcher path: $launcher"
    (( marker_present )) || die "refusing to modify unmanaged launcher: $launcher"
    launcher_present=1
  fi
  plugin_present=0
  if [[ -e $plugin || -L $plugin ]]; then
    [[ ! -L $plugin && -d $plugin && -O $plugin && -r $plugin && -w $plugin && -x $plugin ]] \
      || die "unsafe plugin path: $plugin"
    (( marker_present )) || die "refusing to modify unmanaged plugin directory: $plugin"
    check_tree_safe "$plugin"
    plugin_present=1
  fi
  link_present=0
  if [[ -L $link ]]; then
    target=$(readlink "$link") || die "cannot read link: $link"
    [[ $target == "$launcher" ]] || die "refusing to modify unmanaged link: $link -> $target"
    link_present=1
  elif [[ -e $link ]]; then
    die "refusing to modify unmanaged $link"
  fi
  programs_present=0
  if [[ -L $programs ]]; then die "unsafe symlink: $programs"; fi
  if [[ -e $programs ]]; then
    [[ -f $programs && -O $programs && -r $programs ]] || die "unsafe programs.json: $programs"
    programs_present=1
  fi
}

programs_helper() {
  # action path out
  python3 - "$1" "$2" "$launcher" "${3:-}" <<'PY'
import json
import os
import sys

action, path, launcher, out = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]

def fail(message):
    sys.stderr.write("error: " + message + "\n")
    sys.exit(2)

def pairs_no_dups(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            fail("duplicate JSON key in %s: %r" % (path, key))
        obj[key] = value
    return obj

def read_json(filename):
    if os.path.islink(filename):
        fail("refusing symlink: " + filename)
    if not os.path.exists(filename):
        return None
    if not os.path.isfile(filename):
        fail("not a regular file: " + filename)
    try:
        with open(filename, "r", encoding="utf-8") as handle:
            return json.load(handle, object_pairs_hook=pairs_no_dups)
    except SystemExit:
        raise
    except Exception as exc:
        fail("invalid JSON in %s: %s" % (filename, exc))

data = read_json(path)
if action == "validate":
    if data is not None and not isinstance(data, dict):
        fail("top level is not an object: " + path)
    sys.exit(0)
if action == "managed":
    if (isinstance(data, dict) and isinstance(data.get("programs"), dict)
            and isinstance(data["programs"].get("opencode"), dict)
            and data["programs"]["opencode"].get("run") == [launcher]):
        sys.exit(0)
    sys.exit(1)
if data is None:
    if action == "remove":
        sys.exit(0)
    data = {}
if not isinstance(data, dict):
    fail("refusing %s whose top level is not an object" % path)

changed = False
remove_file = False
if action == "install":
    if "programs" in data and not isinstance(data["programs"], dict):
        fail("refusing %s: programs is not an object" % path)
    programs_obj = data.setdefault("programs", {})
    if "opencode" in programs_obj and not isinstance(programs_obj["opencode"], dict):
        fail("refusing %s: programs.opencode is not an object" % path)
    opencode = programs_obj.setdefault("opencode", {})
    if "run" in opencode:
        if opencode["run"] != [launcher]:
            fail("refusing to replace manually edited programs.opencode.run (found %s)" %
                 json.dumps(opencode["run"], ensure_ascii=False))
    else:
        opencode["run"] = [launcher]
        changed = True
elif action == "remove":
    if "programs" in data and not isinstance(data["programs"], dict):
        fail("refusing %s: programs is not an object" % path)
    programs_obj = data.get("programs")
    if isinstance(programs_obj, dict):
        if "opencode" in programs_obj and not isinstance(programs_obj["opencode"], dict):
            fail("refusing %s: programs.opencode is not an object" % path)
        opencode = programs_obj.get("opencode")
        if isinstance(opencode, dict) and "run" in opencode:
            if opencode["run"] != [launcher]:
                fail("refusing to remove manually edited programs.opencode.run (found %s)" %
                     json.dumps(opencode["run"], ensure_ascii=False))
            del opencode["run"]
            changed = True
            if not opencode:
                del programs_obj["opencode"]
            if not programs_obj:
                del data["programs"]
            if not data:
                remove_file = True
else:
    fail("unknown action: " + action)

if not changed:
    sys.exit(0)
if remove_file:
    sys.exit(11)
text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
if out:
    try:
        with open(out, "w", encoding="utf-8") as handle:
            handle.write(text)
    except Exception as exc:
        fail("cannot write %s: %s" % (out, exc))
sys.exit(10)
PY
}

plan_programs() {
  local rc=0
  programs_action=$1
  programs_state=unchanged
  if programs_helper "$programs_action" "$programs" ""; then
    return 0
  else
    rc=$?
  fi
  case $rc in
    10) programs_state=update ;;
    11)
      [[ $programs_action == remove ]] || die "unexpected programs.json update for $programs"
      programs_state=remove
      ;;
    *) die "refusing to modify $programs; programs.opencode.run was manually edited" ;;
  esac
}

write_programs_change() {
  local rc=0
  if [[ $programs_state == update ]]; then
    tmp=$(mktemp "$app_home/.programs.json.tmp.XXXXXX") || die 'cannot create programs.json temp file'
    if programs_helper "$programs_action" "$programs" "$tmp"; then
      rc=0
    else
      rc=$?
    fi
    if (( rc == 10 )); then
      mv -f "$tmp" "$programs" || die "cannot install $programs"
      tmp=''
    elif (( rc == 0 )); then
      rm -f "$tmp"
      tmp=''
    else
      rm -f "$tmp"
      tmp=''
      die "cannot safely update $programs"
    fi
  elif [[ $programs_state == remove ]]; then
    rm -f "$programs" || die "cannot remove $programs"
  fi
}

state_name() {
  if (( $1 )); then printf present; else printf absent; fi
}

make_backup() {
  local managed=$1 launcher_was=$2 link_was=$3 plugin_was=$4 programs_was=$5 b
  b=$(mktemp -d "$home/.local/share/herdr-opencode.backup.XXXXXX") || die 'cannot create backup directory'
  chmod 700 "$b" || die "cannot protect backup directory: $b"
  {
    printf 'version=2\nmanaged=%s\nlauncher=%s\nlink=%s\nplugin=%s\nprograms=%s\nhome=%s\napp_home=%s\nconfig_root=%s\n' \
      "$(state_name "$managed")" "$(state_name "$launcher_was")" "$(state_name "$link_was")" \
      "$(state_name "$plugin_was")" "$(state_name "$programs_was")" "$home" "$app_home" "$config_root"
  } > "$b/manifest" || die "cannot write backup manifest: $b"
  if (( launcher_was )); then cp -p "$launcher" "$b/launcher" || die "cannot back up $launcher"; fi
  if (( plugin_was )); then cp -Rp "$plugin" "$b/plugin" || die "cannot back up $plugin"; fi
  if (( programs_was )); then cp -p "$programs" "$b/programs.json" || die "cannot back up $programs"; fi
  backup=$b
  echo "Backup: $backup"
}

install_marker() {
  tmp=$(mktemp "$app/.herdr-opencode.tmp.XXXXXX") || die 'cannot create marker temp file'
  printf '%s\n' "$marker_text" > "$tmp" || die 'cannot write managed marker'
  mv -f "$tmp" "$marker" || die "cannot install $marker"
  tmp=''
}

install_launcher() {
  tmp=$(mktemp "$bindir/.herdr-opencode.tmp.XXXXXX") || die 'cannot create launcher temp file'
  cat "$src_launcher" > "$tmp" || die 'cannot write launcher'
  chmod 755 "$tmp" || die 'cannot set launcher mode'
  mv -f "$tmp" "$launcher" || die "cannot install $launcher"
  tmp=''
}

install_link() {
  tmp=$(mktemp -d "$linkdir/.herdr-opencode.tmp.XXXXXX") || die 'cannot create link temp directory'
  ln -s "$launcher" "$tmp/link" || die 'cannot create link symlink'
  mv -f "$tmp/link" "$link" || die "cannot install $link"
  rmdir "$tmp" || die 'cannot clean link temp directory'
  tmp=''
}

replace_plugin_from() {
  local source=$1
  stage=$(mktemp -d "$plugins/.herdr-resume.tmp.XXXXXX") || die 'cannot create plugin staging directory'
  cp -R "$source/." "$stage/" || die 'cannot stage plugin files'
  if [[ -e $plugin ]]; then
    old=$(mktemp -d "$plugins/.herdr-resume.old.XXXXXX") || die 'cannot create plugin old path'
    rmdir "$old" || die 'cannot prepare plugin old path'
    mv "$plugin" "$old" || die "cannot move old plugin aside"
    if ! mv "$stage" "$plugin"; then
      mv "$old" "$plugin" || true
      old=''
      die "cannot install $plugin"
    fi
    stage=''
    rm -rf "$old" || die 'cannot remove old plugin staging path'
    old=''
  else
    mv "$stage" "$plugin" || die "cannot install $plugin"
    stage=''
  fi
}

remove_plugin_dir() {
  stage=$(mktemp -d "$plugins/.herdr-resume.remove.XXXXXX") || die 'cannot create plugin removal temp directory'
  rmdir "$stage" || die 'cannot prepare plugin removal path'
  mv "$plugin" "$stage" || die "cannot remove $plugin"
  rm -rf "$stage" || die "cannot delete $plugin"
  stage=''
}

paths_to_check() {
  check_dirs "$home/.local" "$home/.local/share" "$app" "$bindir" "$linkdir" \
    "$config_root" "$plugins" "$app_home"
}

if [[ $action == install ]]; then
  src_launcher=$src/bin/herdr-opencode
  src_tui=$src/tui
  [[ -f $src_launcher && ! -L $src_launcher && -r $src_launcher ]] || die "missing or unsafe source launcher: $src_launcher"
  python3 -c 'import sys; compile(open(sys.argv[1], "rb").read(), sys.argv[1], "exec")' "$src_launcher" \
    || die "invalid Python launcher: $src_launcher"
  [[ -d $src_tui && ! -L $src_tui && -O $src_tui && -r $src_tui && -x $src_tui ]] \
    || die "missing or unsafe source plugin directory: $src_tui"
  check_tree_safe "$src_tui"
  [[ -n $(find "$src_tui" -type f -print) ]] || die "source plugin directory is empty: $src_tui"
  paths_to_check
  scan_state
  plan_programs install

  change_marker=0; (( marker_present )) || change_marker=1
  change_launcher=0
  if (( ! launcher_present )) || ! cmp -s "$src_launcher" "$launcher"; then change_launcher=1; fi
  change_plugin=0
  if (( ! plugin_present )) || ! diff -r "$src_tui" "$plugin" >/dev/null 2>&1; then change_plugin=1; fi
  change_link=0; (( link_present )) || change_link=1
  change_programs=0; [[ $programs_state == update ]] && change_programs=1
  changed=$((change_marker + change_launcher + change_plugin + change_link + change_programs))

  if (( change_launcher )); then echo "Update: $launcher"; fi
  if (( change_plugin )); then echo "Update: $plugin"; fi
  if (( change_link )); then echo "Update: $link"; fi
  if (( change_programs )); then echo "Update: $programs"; fi
  if (( change_marker )); then echo "Update: $marker"; fi
  if (( check )); then echo 'Dry run: no changes made.'; exit 0; fi
  if (( changed == 0 )); then echo "ok: herdr-opencode already installed; + menu: $launcher"; exit 0; fi

  mkdir -p "$home/.local/share" || die 'cannot create backup parent directory'
  make_backup "$marker_present" "$launcher_present" "$link_present" "$plugin_present" "$programs_present"
  mkdir -p "$bindir" "$linkdir" "$plugins" "$app_home" || die 'cannot create destination directories'
  if (( change_marker )); then install_marker; fi
  if (( change_launcher )); then install_launcher; fi
  if (( change_link )); then install_link; fi
  if (( change_plugin )); then replace_plugin_from "$src_tui"; fi
  if (( change_programs )); then write_programs_change; fi
  echo "ok: herdr-opencode installed; manual: $link; + menu: $launcher"
  exit 0
fi

if [[ $action == uninstall ]]; then
  paths_to_check
  scan_state
  plan_programs remove

  remove_marker=0; (( marker_present )) && remove_marker=1
  remove_launcher=0; (( launcher_present )) && remove_launcher=1
  remove_link=0; (( link_present )) && remove_link=1
  remove_plugin=0; (( plugin_present )) && remove_plugin=1
  change_programs=0; [[ $programs_state != unchanged ]] && change_programs=1
  changed=$((remove_marker + remove_launcher + remove_link + remove_plugin + change_programs))

  if (( remove_launcher )); then echo "Remove: $launcher"; fi
  if (( remove_link )); then echo "Remove: $link"; fi
  if (( remove_plugin )); then echo "Remove: $plugin"; fi
  if [[ $programs_state == update ]]; then
    echo "Update: $programs"
  elif [[ $programs_state == remove ]]; then
    echo "Remove: $programs"
  fi
  if (( remove_marker )); then echo "Remove: $marker"; fi
  if (( changed == 0 )); then echo 'ok: herdr-opencode not installed'; exit 0; fi

  mkdir -p "$home/.local/share" || die 'cannot create backup parent directory'
  make_backup "$marker_present" "$launcher_present" "$link_present" "$plugin_present" "$programs_present"
  if (( change_programs )); then write_programs_change; fi
  if (( remove_plugin )); then remove_plugin_dir; fi
  if (( remove_link )); then rm -f "$link" || die "cannot remove $link"; fi
  if (( remove_launcher )); then rm -f "$launcher" || die "cannot remove $launcher"; fi
  if (( remove_marker )); then rm -f "$marker" || die "cannot remove $marker"; fi
  rmdir "$bindir" 2>/dev/null || true
  rmdir "$app" 2>/dev/null || true
  echo "ok: herdr-opencode uninstalled; backup: $backup"
  exit 0
fi

# Rollback only the managed fields/files from an explicit backup directory.
backup=$backup_arg
[[ $backup == /* ]] || die 'backup path must be absolute'
[[ ! -L $backup && -d $backup && -O $backup && -r $backup && -x $backup ]] || die "unsafe backup directory: $backup"
manifest=$backup/manifest
[[ ! -L $manifest && -f $manifest && -O $manifest && -r $manifest ]] || die "missing or unsafe backup manifest: $manifest"
version=''; m_managed=''; m_launcher=''; m_link=''; m_plugin=''; m_programs=''
m_home=''; m_app_home=''; m_config_root=''
while IFS= read -r line || [[ -n $line ]]; do
  [[ $line == *=* ]] || die "invalid backup manifest: $manifest"
  key=${line%%=*}; val=${line#*=}
  case $key in
    version) [[ -z $version ]] || die "duplicate key in backup manifest: $key"; version=$val ;;
    managed) [[ -z $m_managed ]] || die "duplicate key in backup manifest: $key"; m_managed=$val ;;
    launcher) [[ -z $m_launcher ]] || die "duplicate key in backup manifest: $key"; m_launcher=$val ;;
    link) [[ -z $m_link ]] || die "duplicate key in backup manifest: $key"; m_link=$val ;;
    plugin) [[ -z $m_plugin ]] || die "duplicate key in backup manifest: $key"; m_plugin=$val ;;
    programs) [[ -z $m_programs ]] || die "duplicate key in backup manifest: $key"; m_programs=$val ;;
    home) [[ -z $m_home ]] || die "duplicate key in backup manifest: $key"; m_home=$val ;;
    app_home) [[ -z $m_app_home ]] || die "duplicate key in backup manifest: $key"; m_app_home=$val ;;
    config_root) [[ -z $m_config_root ]] || die "duplicate key in backup manifest: $key"; m_config_root=$val ;;
    *) die "invalid backup manifest key: $key" ;;
  esac
done < "$manifest"
[[ $version == 2 ]] || die "unsupported backup manifest version: $version"
for val in "$m_managed" "$m_launcher" "$m_link" "$m_plugin" "$m_programs"; do
  case $val in present|absent) ;; *) die "invalid backup manifest value: $val" ;; esac
done
[[ -n $m_managed && -n $m_launcher && -n $m_link && -n $m_plugin && -n $m_programs \
   && -n $m_home && -n $m_app_home && -n $m_config_root ]] \
  || die "incomplete backup manifest: $manifest"
[[ $m_home == "$home" && $m_app_home == "$app_home" && $m_config_root == "$config_root" ]] \
  || die "backup targets different paths; set HERDR_APP_HOME/OPENCODE_CONFIG_DIR/XDG_CONFIG_HOME to match: $backup"
[[ $m_link != present || $m_launcher == present ]] || die "inconsistent backup manifest: $manifest"
[[ $m_managed == present || ( $m_launcher == absent && $m_plugin == absent ) ]] \
  || die "inconsistent backup manifest: $manifest"
if [[ $m_launcher == present ]]; then
  [[ -f $backup/launcher && ! -L $backup/launcher && -O $backup/launcher && -r $backup/launcher ]] \
    || die "invalid backup launcher: $backup"
else
  [[ ! -e $backup/launcher && ! -L $backup/launcher ]] || die "unexpected backup launcher: $backup"
fi
if [[ $m_plugin == present ]]; then
  [[ -d $backup/plugin && ! -L $backup/plugin && -O $backup/plugin && -r $backup/plugin && -x $backup/plugin ]] \
    || die "invalid backup plugin: $backup"
  check_tree_safe "$backup/plugin"
else
  [[ ! -e $backup/plugin && ! -L $backup/plugin ]] || die "unexpected backup plugin: $backup"
fi
if [[ $m_programs == present ]]; then
  [[ -f $backup/programs.json && ! -L $backup/programs.json && -O $backup/programs.json && -r $backup/programs.json ]] \
    || die "invalid backup programs.json: $backup"
  programs_helper validate "$backup/programs.json" "" || die "invalid backup programs.json: $backup"
else
  [[ ! -e $backup/programs.json && ! -L $backup/programs.json ]] || die "unexpected backup programs.json: $backup"
fi

paths_to_check
scan_state

target_run=0
if [[ $m_programs == present ]]; then
  if programs_helper managed "$backup/programs.json" ""; then
    target_run=1
  else
    rc=$?
    (( rc == 1 )) || die "invalid backup programs.json: $backup"
  fi
fi
if (( target_run )); then
  plan_programs install
else
  plan_programs remove
fi

restore_marker=0; remove_marker=0
if [[ $m_managed == present ]]; then
  (( marker_present )) || restore_marker=1
elif (( marker_present )); then
  remove_marker=1
fi
restore_launcher=0; remove_launcher=0
if [[ $m_launcher == present ]]; then
  if (( ! launcher_present )) || ! cmp -s "$backup/launcher" "$launcher"; then restore_launcher=1; fi
elif (( launcher_present )); then
  remove_launcher=1
fi
restore_link=0; remove_link=0
if [[ $m_link == present ]]; then
  (( link_present )) || restore_link=1
elif (( link_present )); then
  remove_link=1
fi
restore_plugin=0; remove_plugin=0
if [[ $m_plugin == present ]]; then
  if (( ! plugin_present )) || ! diff -r "$backup/plugin" "$plugin" >/dev/null 2>&1; then restore_plugin=1; fi
elif (( plugin_present )); then
  remove_plugin=1
fi
change_programs=0; [[ $programs_state != unchanged ]] && change_programs=1

changed=$((restore_marker + remove_marker + restore_launcher + remove_launcher + restore_link + remove_link + restore_plugin + remove_plugin + change_programs))
if (( restore_launcher )); then echo "Restore: $launcher"; elif (( remove_launcher )); then echo "Remove: $launcher"; fi
if (( restore_plugin )); then echo "Restore: $plugin"; elif (( remove_plugin )); then echo "Remove: $plugin"; fi
if (( restore_link )); then echo "Restore: $link"; elif (( remove_link )); then echo "Remove: $link"; fi
if (( change_programs )); then
  if (( target_run )); then echo "Restore: $programs"
  elif [[ $programs_state == remove ]]; then echo "Remove: $programs"
  else echo "Update: $programs"
  fi
fi
if (( restore_marker )); then echo "Update: $marker"; elif (( remove_marker )); then echo "Remove: $marker"; fi
if (( changed == 0 )); then echo "ok: already matches backup $backup"; exit 0; fi

if (( restore_marker )); then mkdir -p "$app" || die 'cannot create application directory'; fi
if (( restore_launcher )); then mkdir -p "$bindir" || die 'cannot create launcher directory'; fi
if (( restore_link )); then mkdir -p "$linkdir" || die 'cannot create link directory'; fi
if (( restore_plugin )); then mkdir -p "$plugins" || die 'cannot create plugin directory'; fi
if (( change_programs )); then mkdir -p "$app_home" || die 'cannot create Herdr config directory'; fi

if (( restore_marker )); then install_marker; fi
if (( restore_launcher )); then
  tmp=$(mktemp "$bindir/.herdr-opencode.tmp.XXXXXX") || die 'cannot create launcher temp file'
  cp -p "$backup/launcher" "$tmp" || die 'cannot restore launcher from backup'
  mv -f "$tmp" "$launcher" || die "cannot restore $launcher"
  tmp=''
fi
if (( restore_link )); then install_link; fi
if (( restore_plugin )); then replace_plugin_from "$backup/plugin"; fi
if (( change_programs )); then write_programs_change; fi
if (( remove_plugin )); then remove_plugin_dir; fi
if (( remove_link )); then rm -f "$link" || die "cannot remove $link"; fi
if (( remove_launcher )); then rm -f "$launcher" || die "cannot remove $launcher"; fi
if (( remove_marker )); then rm -f "$marker" || die "cannot remove $marker"; fi
rmdir "$bindir" 2>/dev/null || true
rmdir "$app" 2>/dev/null || true
echo "ok: rolled back from $backup"
