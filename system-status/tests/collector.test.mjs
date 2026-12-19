import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once as event } from "node:events";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createSampler } from "../collector.mjs";

const df = "/dev/x 120 25 75 25% ";
const disk = { used: 25600, total: 102400, percent: 25, mount: "/" };
const stats = ["cpu 10 0 0 50 5", "cpu 70 0 0 80 15", null, "cpu 80 0 0 90 15"];
let nvidia = "24, 2048, 8192\n10, 20, 30";
const linux = createSampler("linux", {
  async read(path) {
    if (path === "/proc/meminfo") return "MemTotal: 100 kB\nMemAvailable: 30 kB";
    assert.equal(path, "/proc/stat");
    const text = stats.shift();
    if (!text) throw new Error("proc unavailable");
    return text;
  },
  run(file, args) {
    if (file === "nvidia-smi") {
      assert.deepEqual(args, ["--query-gpu=utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"]);
      return nvidia;
    }
    assert.equal(file, "df");
    assert.deepEqual(args, ["-Pk", "/"]);
    return df + "/";
  },
});
const first = await linux();
assert.equal(first.cpu, null);
assert.deepEqual(first.memory, { used: 71680, total: 102400 });
assert.deepEqual(first.gpu, { load: 24, used: 2147483648, total: 8589934592 });
assert.deepEqual(first.disk, disk);
nvidia = "";
const second = await linux();
assert.equal(second.cpu, 60);
assert.equal(second.gpu, null);
assert.equal((await linux()).cpu, null);
assert.equal((await linux()).cpu, null, "missing /proc/stat resets the baseline");

const tools = new Map([
  ["/usr/sbin/iostat -C -n 0 -c 2 -w 1", "us sy id\n5 5 90\n20 10 70"],
  ["/usr/bin/vm_stat", "(page size of 4096 bytes)\nAnonymous pages: 10.\nPages purgeable: 2.\nPages wired down: 3.\nPages occupied by compressor: 1."],
  ["/usr/sbin/ioreg -r -d 1 -c IOAccelerator", '"Device Utilization %"=0,"In use system memory"=12345'],
  ["/bin/df -Pk /System/Volumes/Data", df + "/System/Volumes/Data"],
]);
const mac = createSampler("darwin", { run: (file, args) => tools.get([file, ...args].join(" ")) ?? "" });
const apple = await mac();
assert.equal(apple.cpu, 30);
assert.deepEqual(apple.memory, { used: 12 * 4096, total: totalmem() });
assert.deepEqual(apple.gpu, { load: 0, used: 12345, total: totalmem() });
assert.deepEqual(apple.disk, { ...disk, mount: "/System/Volumes/Data" });
tools.clear();
const missing = await mac();
for (const key of ["cpu", "memory", "gpu", "disk"]) assert.equal(missing[key], null);

const collector = fileURLToPath(new URL("../collector.mjs", import.meta.url));
const home = await mkdtemp(join(tmpdir(), "collector-test-"));
const dir = join(home, ".cache", "herdr-system-status");
const path = join(dir, "metrics.json");
const options = { cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin" }, timeout: 10_000 };
const launch = (...args) => promisify(execFile)(process.execPath, [collector, ...args], options);
const mode = async file => (await stat(file)).mode & 0o777;
try {
  const start = Date.now();
  await launch("--once");
  const text = await readFile(path, "utf8");
  const snapshot = JSON.parse(text);
  assert.deepEqual(Object.keys(snapshot).sort(), ["cpu", "disk", "gpu", "memory", "os", "timestamp", "version"]);
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.os, process.platform);
  assert.ok(snapshot.timestamp >= start && snapshot.timestamp <= Date.now());
  assert.equal(await mode(dir), 0o700);
  assert.equal(await mode(path), 0o600);

  // Keep the original inode open: a write in place would change its contents.
  const original = await open(path, "r");
  const loop = execFile(process.execPath, [collector], options);
  const closed = event(loop, "close");
  try {
    let latest = snapshot;
    let updates = 0;
    while (updates < 2 && loop.exitCode === null && loop.signalCode === null) {
      await sleep(100);
      const next = JSON.parse(await readFile(path, "utf8"));
      if (next.timestamp === latest.timestamp) continue;
      if (updates === 1) assert.ok(next.timestamp - latest.timestamp >= 1500, "polling too quickly");
      latest = next;
      updates++;
    }
    assert.equal(updates, 2);
    assert.equal(await original.readFile("utf8"), text);
  } finally {
    loop.kill();
    await original.close();
    await closed;
  }

  await chmod(dir, 0o755);
  await rm(path);
  await mkdir(path); // force rename failure, including on privileged test runners
  await assert.rejects(launch("--once"), { code: 1 });
  assert.equal(await mode(dir), 0o700);
  assert.deepEqual(await readdir(dir), ["metrics.json"], "failed publication leaked a temporary file");
  await rm(dir, { recursive: true });
  await symlink(home, dir);
  const blocked = Date.now();
  await assert.rejects(launch(), { code: 1, stderr: /Unsafe cache directory/ });
  assert.ok(Date.now() - blocked >= 3800, "foreground loop should retry before exiting");
  await assert.rejects(stat(join(home, "metrics.json")), { code: "ENOENT" });

  // Exercise the real Linux command runner even when the test OS is Darwin.
  await writeFile(join(home, "nvidia-smi"), "#!/bin/sh\nexec /bin/sleep 10\n", { mode: 0o700 });
  const oldPath = process.env.PATH;
  try {
    process.env.PATH = home; // no df; fake NVIDIA tool exceeds the timeout
    const before = Date.now();
    const timed = await createSampler("linux", { read: async () => "" })();
    assert.equal(timed.gpu, null);
    assert.equal(timed.disk, null);
    assert.ok(timed.timestamp - before >= 1400 && timed.timestamp - before < 5000);
  } finally {
    if (oldPath == null) delete process.env.PATH;
    else process.env.PATH = oldPath;
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
console.log("ok: Linux and macOS sampling, missing and slow commands, private atomic snapshots, loop and write errors");
