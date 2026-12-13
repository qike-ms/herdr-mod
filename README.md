# herdr-mod

Mods for [Herdr](https://herdr.dev).

| Mod | What it does |
|---|---|
| [system-status](system-status/) | Footer with CPU, GPU, VRAM, RAM and disk use of the machine behind the shown space (macOS and Linux, local or SSH). |

![system-status](system-status/preview.png)

## Install

Ask your agent: *"Read ~/.config/herdr-app/AGENTS.md, then add this mod:
https://github.com/qike-ms/herdr-mod/tree/main/system-status"*, or run:

```sh
git clone --depth 1 https://github.com/qike-ms/herdr-mod.git
herdr-mod/system-status/install.sh --switch   # needs jq and rsync
```

`ctrl-shift-l` switches back to your previous layout.

## License

Apache-2.0. `system-status` is adapted from
[zrmnelson/herdr-system-stats](https://github.com/zrmnelson/herdr-system-stats); see [NOTICE](NOTICE).
