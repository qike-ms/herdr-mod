import assert from "node:assert/strict";
import { cpuSample, cpuUsage, memorySample, gpuSample, macCpuUsage, macMemorySample, macGpuSample, diskSample, formatPercent, formatGB } from "../mods/system-status/logic.mjs";

// Linux guest counters are already included in user/nice: never double count.
const before = cpuSample("cpu  100 10 20 300 30 5 5 10 40 0\ncpu0 0 0");
const after = cpuSample("cpu  140 10 30 330 40 5 5 20 60 0\n");
assert.deepEqual(before, {total: 480, idle: 330});
assert.deepEqual(after, {total: 580, idle: 370});
assert.equal(cpuUsage(before, after), 60);
assert.equal(cpuUsage(null, after), null);
assert.equal(cpuUsage(after, after), null);
assert.equal(cpuUsage(after, before), null);
assert.equal(cpuSample("not a proc stat"), null);
assert.equal(cpuSample("cpu  1 NaN 3 4"), null);
assert.equal(cpuUsage({total: 0, idle: 0}, {total: 100, idle: -1}), null);

assert.deepEqual(memorySample("MemTotal:  8000000 kB\nMemFree: 100000 kB\nMemAvailable: 3000000 kB\n"), {used: 5120000000, total: 8192000000});
assert.equal(memorySample("MemTotal: 8000 kB\n"), null);
assert.equal(memorySample("MemTotal: 8000 kB\nMemAvailable: 9000 kB\n"), null);
assert.equal(memorySample("MemTotal: 0 kB\nMemAvailable: 0 kB\n"), null);

assert.deepEqual(gpuSample("24, 2048, 8192\n"), {load: 24, used: 2147483648, total: 8589934592});
assert.deepEqual(gpuSample("0, 0, 8192\n42, 100, 200"), {load: 0, used: 0, total: 8589934592});
assert.deepEqual(gpuSample("[N/A], 1024, 8192"), {load: null, used: 1073741824, total: 8589934592});
assert.equal(gpuSample("NVIDIA-SMI has failed"), null);
assert.equal(gpuSample(""), null);
assert.deepEqual(gpuSample("101, -1, 0"), {load: null, used: null, total: null});
assert.equal(formatPercent(0), "0%");
assert.equal(formatPercent(24.6), "25%");
assert.equal(formatPercent(null), "—");
assert.equal(formatPercent(NaN), "—");
assert.equal(formatGB(2147483648), "2.1 GB"); // Decimal GB, not mislabeled GiB.
assert.equal(formatGB(0), "0.0 GB");
assert.equal(formatGB(null), "—");

// macOS: iostat's second sample is the live interval; the first is since boot.
assert.equal(macCpuUsage("      cpu    load average\n us sy id   1m   5m   15m\n  8  4 87  2.77 3.23 3.67\n 20 10 70  2.77 3.23 3.67\n"), 30);
assert.equal(macCpuUsage(""), null);
const vm = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages wired down:   100.\nPages purgeable:   10.\nAnonymous pages:   1000.\nPages occupied by compressor:   50.\n";
assert.deepEqual(macMemorySample(vm, 1e9), {used: 1140 * 16384, total: 1e9}); // Activity Monitor's Memory Used.
assert.equal(macMemorySample(vm, 1e6), null); // used > total is invalid.
assert.equal(macMemorySample("garbage", 1e9), null);
const gpu = macGpuSample('"PerformanceStatistics" = {"Device Utilization %"=29,"In use system memory"=672956416}', 1e10);
assert.deepEqual(gpu, {load: 29, used: 672956416, total: 1e10});
assert.deepEqual(macGpuSample("", 1e10), {load: null, used: null, total: 1e10});
const df = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/mapper/vg-root 486903968 320836880 141260280 70% /\n";
const d = diskSample(df);
assert.equal(Math.round(d.percent), 69); // used / (used + available), like df's Capacity.
assert.equal(d.mount, "/");
assert.equal(diskSample("/dev/disk3s5 100 50 50 50% /Volumes/My Disk").mount, "/Volumes/My Disk");
assert.equal(diskSample(""), null);
console.log("ok: CPU deltas, RAM, NVIDIA parsing, df parsing, macOS iostat/vm_stat/ioreg parsing, unavailable/reset data and units");
