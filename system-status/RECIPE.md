# System Status

A 28px footer that shows CPU, GPU, VRAM, RAM and disk use of the machine
behind the space on screen. Switch to a space on an SSH machine and the
readings switch to that machine; switch back and they show this computer.
Works for macOS and Linux machines, local or remote, with nothing installed
on the remote side.

![System Status](preview.png)

## What you see

A 28px footer in the theme's `chrome` background with a 1px `border` top rule,
14px horizontal padding, 11.8px `muted` text. Left: the shown space's machine
(server icon) or "This computer" (monitor icon), the git branch, and
`N agents` with `· N needs you` in `blocked` when any agent is blocked.
Flexible space. Right, 18px apart: CPU, GPU, VRAM, RAM, DISK, then a 1px
divider and the Commands hint.

Each metric is a 14px tinted SVG, a 10.5px uppercase `dim` label and a
Geist Mono value in `foreground`. CPU, GPU and DISK are whole percentages;
VRAM and RAM are used decimal GB with one decimal. Icon and value turn
`blocked` at 90%. Unavailable readings show `—`.

Labels drop as the footer narrows: branch below 1100px, machine below 800px,
the full shortcut below 1000px (just `commands`).

## How it behaves

- Samples every 2000ms; never overlaps polls.
- Follows the shown space's `machine` (null = this computer). On a switch,
  the old machine's readings hide (`—`) until the new machine's first
  sample; Linux CPU needs two samples (about 2s).
- Each machine's OS (local or remote) is detected once with `uname -s`;
  a failure retries next round.
- Hover a metric: machine name, what it measures, totals, units, cadence.
- Click the Commands hint: `app.palette`. The hint shows the person's real
  palette binding (`⌘⇧P` on macOS, `Ctrl+Shift+P` elsewhere).
- No custom animation; agent statuses only affect the count line.

## Built from

One `View` in `mods/system-status/main.js` (`h_flex`, `div`, tinted `svg`);
pure parsers in `logic.mjs`. `mod.json` is `{"place":"none"}`: the layout
places it. Herdr APIs: `spaces`, `agents`, `theme`, `keys`, `window`, `run`,
`readTextFile`, `exec` (with `on: space.machine` for remote spaces),
`cx.timer.every`, `cx.spawn`, `cx.notify`.

Sources, per machine OS (1500ms timeout locally, 3000ms remote):

| | Linux | macOS |
|---|---|---|
| CPU | `/proc/stat` deltas, excluding idle + iowait | `/usr/sbin/iostat -C -n 0 -c 2 -w 1`, 100 − idle |
| RAM | `/proc/meminfo` MemTotal − MemAvailable | `/usr/bin/vm_stat`: anonymous − purgeable + wired + compressed (Activity Monitor's Memory Used); total from `sysctl -n hw.memsize`, cached |
| GPU / VRAM | `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits` (first GPU, PATH) | `/usr/sbin/ioreg -r -d 1 -c IOAccelerator`: `Device Utilization %`, `In use system memory` (unified memory) |
| DISK | `df -Pk /` | `/bin/df -Pk /System/Volumes/Data` |

Disk percent is used ÷ (used + available), like df's Capacity column.

Install: `system-status/install.sh [--switch]` copies the mod into
`${HERDR_APP_HOME:-~/.config/herdr-app}/mods/` and, once, creates the
personal layout `main-stats`: the shipped `main` layout with its empty
`work-bottom` row replaced by a 28px block of `system-status`.
`--switch` shows it.

## Watch out

- Readings come from programs run on the machine; no network, no shell,
  no daemon, no files written.
- macOS `/` is the sealed system volume (~20% full); user data is on
  `/System/Volumes/Data`, which is what Finder reports.
- Apple silicon has no separate VRAM: the VRAM slot is GPU memory in use
  out of unified RAM.
- AMD/Intel GPUs on Linux show `—`; so does an NVIDIA box whose
  `nvidia-smi` is not on the login PATH.
- Shipped layouts are read-only and clones are never updated by Herdr:
  re-running the installer updates the mod but never rewrites `main-stats`.
- Tested on Herdr App 0.1.21, macOS (Apple silicon) and Linux x86-64.

## Done when

1. `node system-status/tests/system-status-logic.test.mjs` passes.
2. `node --experimental-vm-modules system-status/tests/system-status-runtime.test.mjs`
   passes (Linux, macOS, remote-space following, stale-reading hiding).
3. `herdr-app check <installed mod folder>` passes; `herdr-app status` has no errors.
4. After two samples all five readings show on this computer, and switching
   to a remote space shows that machine's numbers, matching `df`, `free` / Activity Monitor.
