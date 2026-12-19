// SPDX-License-Identifier: Apache-2.0
// Modified from herdrdev/herdr-app v0.1.15 defaults/mods/workspace-status/main.js.
// Changes: local/remote collector reads, direct CPU/RAM/GPU/disk fallback, bundled icons, polling and compact layout.
// See LICENSE, NOTICE and licenses/LICENSE-Lucide.txt for attribution.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, theme, run, window, keys, home, readTextFile, exec } from "herdr";
import { cpuSample, cpuUsage, memorySample, gpuSample, macCpuUsage, macMemorySample, macGpuSample, diskSample, formatPercent, formatGB } from "./logic.mjs";

/** @typedef {import("gpui-kit").Context} Context */
/** @typedef {Record<string, import("gpui-kit").Color>} Theme */
/** @typedef {{timestamp: number, os: string, cpu: number | null, counters?: ReturnType<typeof cpuSample>,
 * memory: ReturnType<typeof memorySample>, gpu: ReturnType<typeof gpuSample>, disk: ReturnType<typeof diskSample>}} Sample */

const METRICS = ".cache/herdr-system-status/metrics.json";
const READ_TIMEOUT = 1500;
const MAX_AGE = 10_000;
const shownMachine = () => spaces().find(s => s.active)?.machine ?? null;

/** @param {number} timestamp */
function fresh(timestamp) {
  if (!Number.isSafeInteger(timestamp)) return false;
  const age = Date.now() - timestamp;
  return age >= 0 && age <= MAX_AGE;
}

/** @param {number} n */
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100;
/** @param {{used: number, total: number}} value */
const bytes = value => Number.isSafeInteger(value?.total) && value.total > 0 &&
  Number.isSafeInteger(value.used) && value.used >= 0 && value.used <= value.total;

/** @param {string | null} machine @returns {Promise<Sample | null>} */
async function readSnapshot(machine) {
  let text;
  if (machine === null) {
    text = await readTextFile(`${home()}/${METRICS}`);
  } else {
    const result = await exec("/bin/cat", [METRICS], {on: machine, timeout: READ_TIMEOUT});
    if (result.code !== 0) return null;
    text = result.stdout;
  }
  if (!text || text.length > 16_384) return null;
  const {version, timestamp, os, cpu, memory, gpu, disk} = JSON.parse(text);
  if (version !== 1 || (os !== "linux" && os !== "darwin")) return null;
  if (cpu !== null && !percent(cpu)) return null;
  if (memory !== null && !bytes(memory)) return null;
  // The shared GPU parsers can report utilization and memory independently.
  if (gpu !== null) {
    if (!gpu || (gpu.load !== null && !percent(gpu.load))) return null;
    if (gpu.used !== null && !bytes(gpu)) return null;
    if (gpu.total !== null && (!Number.isSafeInteger(gpu.total) || gpu.total <= 0)) return null;
  }
  if (disk !== null && (!bytes(disk) || !percent(disk.percent) ||
    typeof disk.mount !== "string" || !disk.mount.startsWith("/") || /[\x00-\x1f\x7f]/.test(disk.mount))) return null;
  return {timestamp, os, cpu, memory, gpu, disk};
}

// Bridge promises (including remote file reads) need not settle, even on disconnect.
/** @template T @param {Context} cx @param {Promise<T>} work @param {number} ms */
function within(cx, work, ms) {
  /** @returns {null} */
  const unavailable = () => null;
  return Promise.race([work.catch(unavailable), cx.sleep(ms).then(unavailable)]);
}

export default class WorkspaceStatus extends View {
  /** @type {number} */
  width = 1200;

  /** @param {unknown} _props @param {Context} cx */
  init(_props, cx) {
    this.request = 0;
    this.refreshing = false;
    /** @type {string | null} */
    this.machine = null;
    this.os = new Map();
    this.memsize = new Map();
    this.setSample(cx, null);
    cx.timer.every(2000, cx => this.refresh(cx));
    this.refresh(cx);
  }

  /** @param {Context} cx @param {Sample | null} sample */
  setSample(cx, sample) {
    this.timestamp = sample?.timestamp ?? null;
    this.sampleOS = sample?.os;
    this.cpu = sample?.cpu ?? null;
    this.previousCpu = sample?.counters ?? null;
    this.memory = sample?.memory ?? null;
    this.gpu = sample?.gpu ?? null;
    this.disk = sample?.disk ?? null;
    // Force a redraw at expiry even if the next poll is stuck.
    this.expiry?.cancel();
    this.expiry = null;
    if (sample) {
      const delay = sample.timestamp + MAX_AGE + 1 - Date.now();
      this.expiry = cx.timer.after(Math.max(1, delay), cx => cx.notify());
    }
  }

  /** @param {Context} cx */
  refresh(cx) {
    const machine = shownMachine();
    if (this.refreshing && machine === this.machine) return;
    if (machine !== this.machine) {
      this.setSample(cx, null);
      this.machine = machine;
    }
    this.refreshing = true;
    const request = ++this.request;
    const current = () => request === this.request && machine === shownMachine();
    cx.spawn(async cx => {
      try {
        const snapshot = await within(cx, readSnapshot(machine), READ_TIMEOUT);
        if (!current()) return;
        if (fresh(snapshot?.timestamp)) {
          this.setSample(cx, snapshot);
        } else {
          const direct = await this.sample(cx, machine, current);
          if (current()) this.setSample(cx, direct);
        }
      } finally {
        if (request === this.request) {
          this.refreshing = false;
          cx.notify();
        }
      }
    });
  }

  /** @param {Context} cx @param {string | null} machine @param {() => boolean} current @returns {Promise<Sample | null>} */
  async sample(cx, machine, current) {
    const on = machine ?? undefined;
    const timeout = machine ? 3000 : 1500;
    const run = (/** @type {string} */ cmd, /** @type {string[]} */ args) =>
      within(cx, exec(cmd, args, {timeout, on}).then(r => r.code === 0 ? r.stdout : null), timeout + 250);
    // Detect each machine's OS once; window() can be null at startup.
    const os = this.os.get(machine) ?? (await run("uname", ["-s"]))?.trim().toLowerCase();
    if (!current() || (os !== "darwin" && os !== "linux")) return null;
    this.os.set(machine, os);
    const timestamp = Date.now();
    if (os === "darwin") {
      // macOS has no /proc: built-in iostat, vm_stat and ioreg (Apple GPU, unified memory).
      const [total, cpu, memory, gpu, disk] = await Promise.all([
        this.memsize.get(machine) || run("/usr/sbin/sysctl", ["-n", "hw.memsize"]).then(Number),
        run("/usr/sbin/iostat", ["-C", "-n", "0", "-c", "2", "-w", "1"]),
        run("/usr/bin/vm_stat", []),
        run("/usr/sbin/ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]),
        run("/bin/df", ["-Pk", "/System/Volumes/Data"]),
      ]);
      if (current() && total > 0) this.memsize.set(machine, total);
      return {timestamp, os, cpu: cpu ? macCpuUsage(cpu) : null,
        memory: memory ? macMemorySample(memory, total) : null, gpu: gpu ? macGpuSample(gpu, total) : null,
        disk: disk ? diskSample(disk) : null};
    }
    // Linux: /proc and nvidia-smi from PATH. No network or shell commands.
    const [stat, memory, gpu, disk] = await Promise.all([
      within(cx, readTextFile("/proc/stat", {on}), timeout),
      within(cx, readTextFile("/proc/meminfo", {on}), timeout),
      run("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]),
      run("df", ["-Pk", "/"]),
    ]);
    const counters = stat ? cpuSample(stat) : null;
    return {timestamp, os, cpu: cpuUsage(fresh(this.timestamp) ? this.previousCpu : null, counters), counters,
      memory: memory ? memorySample(memory) : null, gpu: gpu ? gpuSample(gpu) : null,
      disk: disk ? diskSample(disk) : null};
  }

  gpuName() {
    return this.sampleOS === "darwin" ? "Apple GPU (unified memory)" : "NVIDIA GPU";
  }

  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("commands") instead of lying.
  hint() {
    const mac = window()?.platform === "macos";
    /** @type {Record<string, string>} */
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  render() {
    const t = /** @type {Theme} */ (theme());
    const space = spaces().find(s => s.active);
    const valid = (space?.machine ?? null) === this.machine && fresh(this.timestamp);
    const cpu = valid ? this.cpu : null, gpu = valid ? this.gpu : null, memory = valid ? this.memory : null,
      disk = valid ? this.disk : null;
    const gpuName = valid ? this.gpuName() : "GPU";
    /** @param {string} name @param {string} value @param {number | null | undefined} percent @param {string} detail */
    const metric = (name, value, percent, detail) => {
      const warning = percent != null && percent >= 90;
      return h_flex().id(`metric-${name}`).gap(5).items_center().flex_shrink_0()
        .tooltip(`${space?.machine ?? "This computer"} · ${detail} · refreshes every 2 seconds`)
        .accessibility_label(`${name.toUpperCase()} ${value}. ${detail}`)
        .child(svg(`mods/system-status/${name}.svg`).size(14).text_color(warning ? t.blocked : t.muted))
        .child(div().text_size(10.5).text_color(t.dim).child(name.toUpperCase()))
        .child(div().font_family("Geist Mono").text_color(warning ? t.blocked : t.foreground).child(value));
    };
    const list = agents();
    const needs = list.filter(a => a.status === "blocked").length;
    /** @param {string} icon @param {string} text */
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/system-status/${icon}.svg`).size(13)).child(text);
    return h_flex().id("status-root").size_full().px(14).gap(16).items_center().overflow_hidden()
      .on_size_change((size, cx) => { if (this.width !== size.width) { this.width = size.width; cx.notify(); } })
      .bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .when(this.width >= 800, el => el.child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer")))
      .when(Boolean(space?.branch) && this.width >= 1100, el => el.child(label("branch", space.branch).max_w(180).truncate()))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} agents`)
        .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`· ${needs} needs you`))))
      .child(div().flex_1())
      .child(h_flex().gap(18).items_center().flex_shrink_0()
        .child(metric("cpu", formatPercent(cpu), cpu, "CPU busy time (excluding idle and I/O wait)"))
        .child(metric("gpu", formatPercent(gpu?.load), gpu?.load, `${gpuName} utilization`))
        .child(metric("vram", formatGB(gpu?.used), gpu?.total ? gpu.used / gpu.total * 100 : null,
          `${gpuName} memory used / ${formatGB(gpu?.total)} total; decimal GB`))
        .child(metric("ram", formatGB(memory?.used), memory ? memory.used / memory.total * 100 : null,
          `RAM used / ${formatGB(memory?.total)} total (total minus available); decimal GB`))
        .child(metric("disk", formatPercent(disk?.percent), disk?.percent,
          `Disk ${disk?.mount ?? ""} ${formatGB(disk?.used)} used / ${formatGB(disk?.total)}; decimal GB`)))
      .child(div().w(1).h(12).bg(t.border).flex_shrink_0())
      .child(div().id("palette").text_color(t.dim).flex_shrink_0().tooltip(this.hint())
        .on_click(() => run("app.palette")).child(this.width >= 1000 ? this.hint() : "commands"));
  }
}
