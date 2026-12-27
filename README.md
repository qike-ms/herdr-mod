# herdr-mod

Mods for [Herdr](https://herdr.dev).

| Mod | What it does |
|---|---|
| [system-status](system-status/) | Footer with CPU, GPU, VRAM, RAM and disk use of the machine behind the shown space (macOS and Linux, local or SSH). |
| [opencode-session](opencode-session/) | Labels and OSC 7577 resume reporting for local interactive OpenCode sessions in Herdr (Linux). |

![system-status](system-status/preview.png)

## Install

Ask your agent: *"Read ~/.config/herdr-app/AGENTS.md, then add this mod:
https://github.com/qike-ms/herdr-mod/tree/main/system-status"*, or run:

```sh
git clone --depth 1 https://github.com/qike-ms/herdr-mod.git
herdr-mod/system-status/install.sh --switch   # needs jq and rsync
```

`ctrl-shift-l` switches back to your previous layout.

For local interactive OpenCode session labels and resume, see
[opencode-session](opencode-session/) and its
[sample commands](opencode-session/SAMPLE_COMMANDS.md).

### Optional collector (Node.js 18+)

Run `herdr-mod/system-status/install-collector.sh [--check]` separately on each
local or SSH host where you want background sampling every 2 seconds. The
footer collects directly if the sample is missing, malformed or over 10 seconds
old. See [sample commands](system-status/SAMPLE_COMMANDS.md).

## License

Apache-2.0. `system-status` is adapted from
[zrmnelson/herdr-system-stats](https://github.com/zrmnelson/herdr-system-stats); see [NOTICE](NOTICE).
