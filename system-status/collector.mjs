// SPDX-License-Identifier: Apache-2.0
// Run in the foreground with `node collector.mjs` or publish one sample with --once.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir, totalmem } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  cpuSample, cpuUsage, memorySample, gpuSample, diskSample,
  macCpuUsage, macMemorySample, macGpuSample,
} from "./mods/system-status/logic.mjs";

const interval = 2000;
const execute = promisify(execFile);
const missingUntil = new Map();

async function command(file, args) {
  // In particular, avoid a failed spawn every two seconds on non-NVIDIA hosts.
  if (missingUntil.get(file) > performance.now()) return "";
  try {
    const { stdout } = await execute(file, args, {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
      timeout: 1500, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    if (error.code === "ENOENT") missingUntil.set(file, performance.now() + 60_000);
    return "";
  }
}

export function createSampler(os, { run = command, read = readFile } = {}) {
  if (os !== "darwin" && os !== "linux") throw new Error("Unsupported OS");
  const total = os === "darwin" ? totalmem() : null; // hw.memsize, without spawning sysctl
  let previous = null;
  return async function sample() {
    let cpu, memory, gpu, disk;
    if (os === "darwin") {
      const [io, vm, registry, df] = await Promise.all([
        run("/usr/sbin/iostat", ["-C", "-n", "0", "-c", "2", "-w", "1"]),
        run("/usr/bin/vm_stat", []),
        run("/usr/sbin/ioreg", ["-r", "-d", "1", "-c", "IOAccelerator"]),
        run("/bin/df", ["-Pk", "/System/Volumes/Data"]),
      ]);
      cpu = macCpuUsage(io);
      memory = macMemorySample(vm, total);
      gpu = macGpuSample(registry, total);
      disk = diskSample(df);
    } else {
      const [stat, meminfo, nvidia, df] = await Promise.all([
        read("/proc/stat", "utf8").catch(() => ""),
        read("/proc/meminfo", "utf8").catch(() => ""),
        run("nvidia-smi", ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]),
        run("df", ["-Pk", "/"]),
      ]);
      const current = cpuSample(stat);
      cpu = cpuUsage(previous, current);
      previous = current;
      memory = memorySample(meminfo);
      gpu = gpuSample(nvidia);
      disk = diskSample(df);
    }
    if (cpu < 0 || cpu > 100) cpu = null;
    // A unified-memory total alone does not mean a GPU was detected.
    if (gpu?.load == null && gpu?.used == null) gpu = null;
    return { version: 1, timestamp: Date.now(), os, cpu, memory, gpu, disk };
  };
}

async function publish(dir, snapshot) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const leaf = await lstat(dir);
  if (!leaf.isDirectory() || leaf.uid !== process.geteuid()) throw new Error("Unsafe cache directory");
  if ((leaf.mode & 0o7777) !== 0o700) await chmod(dir, 0o700);

  const temp = join(dir, `.metrics-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(snapshot) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, join(dir, "metrics.json"));
  } catch (error) {
    if (error.code !== "EEXIST") await unlink(temp).catch(() => {});
    throw error;
  }
}

async function main(args) {
  const once = args[0] === "--once";
  if (args.length && (!once || args.length !== 1)) throw new Error("Usage: node collector.mjs [--once]");
  process.umask(0o077); // Keep owner access even under a restrictive supervisor umask.
  const home = homedir();
  if (!isAbsolute(home)) throw new Error("Expected an absolute home directory");
  const dir = join(home, ".cache", "herdr-system-status");
  const sample = createSampler(process.platform);
  let failures = 0;
  for (;;) {
    const start = performance.now();
    const snapshot = await sample();
    try {
      await publish(dir, snapshot);
      failures = 0;
    } catch (error) {
      if (once || ++failures >= 3) throw error;
    }
    if (once) return;
    // Measure start-to-start, never starting another poll while a write is in flight.
    await sleep(Math.max(0, interval - (performance.now() - start)));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error("system-status collector:", error.code ?? error.message);
    process.exitCode = 1;
  });
}
