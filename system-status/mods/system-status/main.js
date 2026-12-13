// SPDX-License-Identifier: Apache-2.0
// Modified from herdrdev/herdr-app v0.1.15 defaults/mods/workspace-status/main.js.
// Changes: local CPU/RAM/GPU metrics (Linux /proc + NVIDIA, macOS iostat/vm_stat/ioreg), bundled icons, polling and compact layout.
// See LICENSE, NOTICE and licenses/LICENSE-Lucide.txt for attribution.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, agents, theme, run, window, keys, readTextFile, exec } from "herdr";
import { cpuSample, cpuUsage, memorySample, gpuSample, macCpuUsage, macMemorySample, macGpuSample, diskSample, formatPercent, formatGB } from "./logic.mjs";

/** @typedef {import("gpui-kit").Context} Context */
/** @typedef {Record<string, import("gpui-kit").Color>} Theme */

export default class WorkspaceStatus extends View {
  /** @type {number} */
  width = 1200;

  /** @param {unknown} _props @param {Context} cx */
  init(_props, cx) {
    this.cpu = null;
    this.previousCpu = null;
    this.memory = null;
    this.gpu = null;
    this.disk = null;
    this.refreshing = false;
    this.machine = null;
    cx.timer.every(2000, cx => this.refresh(cx));
    this.refresh(cx);
  }

  /** @param {Context} cx */
  refresh(cx) {
    if (this.refreshing) return;
    this.refreshing = true;
    // Follow the shown space's machine (null: this computer).
    const machine = spaces().find(s => s.active)?.machine ?? null;
    cx.spawn(async cx => {
      try {
        const sample = await this.sample(machine);
        if (machine !== this.machine) this.previousCpu = null; // CPU deltas need one machine.
        this.machine = machine;
        const current = sample.stat ? cpuSample(sample.stat) : null;
        this.cpu = sample.cpu ?? cpuUsage(this.previousCpu, current);
        this.previousCpu = current;
        this.memory = sample.memory;
        this.gpu = sample.gpu;
        this.disk = sample.disk ? diskSample(sample.disk) : null;
      } finally {
        this.refreshing = false;
        cx.notify();
      }
    });
  }

  /** @param {string | null} machine */
  async sample(machine) {
    const on = machine ?? undefined;
    const run = (/** @type {string} */ cmd, /** @type {string[]} */ args) =>
      exec(cmd, args, {timeout: machine ? 3000 : 1500, on}).then(r => r.code === 0 ? r.stdout : null, () => null);
    // Detect a remote machine's OS once; this computer's comes from the window.
    this.os ??= {};
    const key = machine ?? "";
    this.os[key] ??= machine ? (await run("uname", ["-s"]))?.trim().toLowerCase() || null
      : window()?.platform === "macos" ? "darwin" : "linux";
    if (this.os[key] === "darwin") {
      // macOS has no /proc: built-in iostat, vm_stat and ioreg (Apple GPU, unified memory).
      this.memsize ??= {};
      const [total, cpu, memory, gpu, disk] = await Promise.all([
        this.memsize[key] || run("/usr/sbin/sysctl", ["-n", "hw.memsize"]).then(Number),
        run("/usr/sbin/iostat", ["-C", "-n", "0", "-c", "2", "-w", "1"]),
        run("/usr/bin/vm_stat", []),
        run("/usr/sbin/ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]),
        run("/bin/df", ["-Pk", "/System/Volumes/Data"]),
      ]);
      if (total > 0) this.memsize[key] = total;
      return {cpu: cpu ? macCpuUsage(cpu) : null, memory: memory ? macMemorySample(memory, total) : null,
        gpu: gpu ? macGpuSample(gpu, total) : null, disk};
    }
    if (this.os[key] !== "linux") {
      if (machine) delete this.os[key]; // Unreachable or unsupported: retry detection next round.
      return {memory: null, gpu: null};
    }
    // Linux: /proc and nvidia-smi from PATH. No network or shell commands.
    const [stat, memory, gpu, disk] = await Promise.all([
      readTextFile("/proc/stat", {on}).catch(() => null),
      readTextFile("/proc/meminfo", {on}).catch(() => null),
      run("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]),
      run("df", ["-Pk", "/"]),
    ]);
    return {stat, memory: memory ? memorySample(memory) : null, gpu: gpu ? gpuSample(gpu) : null, disk};
  }

  /** @param {string} name @param {string} value @param {number | null | undefined} percent @param {string} detail @param {Theme} t */
  metric(name, value, percent, detail, t) {
    const warning = percent != null && percent >= 90;
    return h_flex().id(`metric-${name}`).gap(5).items_center().flex_shrink_0()
      .tooltip(`${this.machine ?? "This computer"} · ${detail} · refreshes every 2 seconds`)
      .accessibility_label(`${name.toUpperCase()} ${value}. ${detail}`)
      .child(svg(`mods/system-status/${name}.svg`).size(14).text_color(warning ? t.blocked : t.muted))
      .child(div().text_size(10.5).text_color(t.dim).child(name.toUpperCase()))
      .child(div().font_family("Geist Mono").text_color(warning ? t.blocked : t.foreground).child(value));
  }

  gpuName() {
    return this.os?.[this.machine ?? ""] === "darwin" ? "Apple GPU (unified memory)" : "NVIDIA GPU";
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
    const fresh = (space?.machine ?? null) === this.machine;
    const cpu = fresh ? this.cpu : null, gpu = fresh ? this.gpu : null, memory = fresh ? this.memory : null,
      disk = fresh ? this.disk : null;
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
        .child(this.metric("cpu", formatPercent(cpu), cpu, "CPU busy time (excluding idle and I/O wait)", t))
        .child(this.metric("gpu", formatPercent(gpu?.load), gpu?.load, `${this.gpuName()} utilization`, t))
        .child(this.metric("vram", formatGB(gpu?.used), gpu?.total ? gpu.used / gpu.total * 100 : null,
          `${this.gpuName()} memory used / ${formatGB(gpu?.total)} total; decimal GB`, t))
        .child(this.metric("ram", formatGB(memory?.used), memory ? memory.used / memory.total * 100 : null,
          `RAM used / ${formatGB(memory?.total)} total (total minus available); decimal GB`, t))
        .child(this.metric("disk", formatPercent(disk?.percent), disk?.percent,
          `Disk ${disk?.mount ?? ""} ${formatGB(disk?.used)} used / ${formatGB(disk?.total)}; decimal GB`, t)))
      .child(div().w(1).h(12).bg(t.border).flex_shrink_0())
      .child(div().id("palette").text_color(t.dim).flex_shrink_0().tooltip(this.hint())
        .on_click(() => run("app.palette")).child(this.width >= 1000 ? this.hint() : "commands"));
  }
}
