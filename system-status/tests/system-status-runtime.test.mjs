// The native GPUI host is unavailable in Node: stub its bridge, execute the real mod.
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const calls = [];
const texts = [];
const assets = [];
const tasks = [];
let failGpu = false;
let appWindow = {platform: "linux"};
let localUname = "Linux\n";
let activeMachine = null;
const reads = [];
let sample = 0;
let notifications = 0;
let timer;
const element = () => new Proxy({}, { get(_target, key) {
  if (key === "child") return value => { if (typeof value === "string") texts.push(value); return element(); };
  if (key === "when") return (condition, apply) => condition ? apply(element()) : element();
  return () => element();
} });
const cx = {
  timer: { every(ms, callback) { assert.equal(ms, 2000); timer = callback; } },
  spawn(callback) { tasks.push(callback(cx)); },
  notify() { notifications++; },
};
const gpui = { View: class {}, div: element, svg(path) { assets.push(path); return element(); } };
const herdr = {
  readTextFile: async (path, options) => (reads.push({path, on: options?.on}), path) === "/proc/stat"
    ? (sample === 0 ? "cpu 100 10 20 300 30 5 5 10 40 0" : "cpu 140 10 30 330 40 5 5 20 60 0")
    : "MemTotal: 8000000 kB\nMemAvailable: 3000000 kB\n",
  exec: async (command, args, options) => {
    calls.push({command, args, options});
    if (failGpu) throw new Error("NVIDIA driver unavailable");
    const uname = options.on ? (options.on === "mac-host" ? "Darwin\n" : "Linux\n") : localUname;
    if (command === "uname") return {code: 0, stdout: uname, stderr: ""};
    if (command === "df" || command === "/bin/df") return {code: 0, stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 1000 250 750 25% " + args[1] + "\n", stderr: ""};
    const mac = {
      "/usr/sbin/sysctl": "8000000000\n",
      "/usr/sbin/iostat": " us sy id\n  5  5 90\n 30 30 40\n",
      "/usr/bin/vm_stat": "(page size of 16384 bytes)\nPages wired down: 100000.\nPages purgeable: 0.\nAnonymous pages: 200000.\nPages occupied by compressor: 12500.\n",
      "/usr/sbin/ioreg": '"Device Utilization %"=12,"In use system memory"=1000000000',
    };
    return {code: 0, stdout: uname === "Darwin\n" ? mac[command] : "24, 2048, 8192\n", stderr: ""};
  },
  spaces: () => [{active: true, machine: activeMachine, branch: "main"}],
  agents: () => [{status: "blocked"}, {status: "idle"}],
  theme: () => Object.fromEntries(["chrome", "border", "muted", "dim", "blocked", "foreground"].map(key => [key, "#888888"])),
  window: () => appWindow,
  keys: () => [{section: "global", action: "app.palette", keys: "ctrl-shift-p"}],
  run() {},
};
const context = vm.createContext({console});
const modules = new Map();
for (const [name, exports] of Object.entries({"gpui-kit": gpui, "gpui-base": {h_flex: element}, herdr})) {
  modules.set(name, new vm.SyntheticModule(Object.keys(exports), function () {
    for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
  }, {context}));
}
const logic = new vm.SourceTextModule(await readFile(new URL("mods/system-status/logic.mjs", root), "utf8"), {context});
modules.set("./logic.mjs", logic);
const main = new vm.SourceTextModule(await readFile(new URL("mods/system-status/main.js", root), "utf8"), {context});
await main.link(name => { assert.ok(modules.has(name), `Unexpected runtime import ${name}`); return modules.get(name); });
await main.evaluate();
const view = new main.namespace.default();
view.init({}, cx);
view.refresh(cx); // An in-flight sample must not overlap.
assert.deepEqual(calls.map(c => c.command), ["uname"]);
await Promise.all(tasks.splice(0));
assert.deepEqual(calls.map(c => c.command), ["uname", "nvidia-smi", "df"], "Resolve Linux commands from PATH, not distro-specific absolute paths");
assert.ok(calls.every(c => c.options.on === undefined && c.options.timeout === 1500));
assert.equal(view.cpu, null);
assert.equal(view.memory.used, 5120000000);
assert.equal(view.gpu.used, 2147483648);

sample = 1;
timer(cx);
await Promise.all(tasks.splice(0));
assert.equal(view.cpu, 60);
view.render();
assert.ok(texts.includes("60%"));
assert.ok(texts.includes("24%"));
assert.ok(texts.includes("2.1 GB"));
assert.ok(texts.includes("5.1 GB"));
assert.ok(texts.includes("Ctrl+Shift+P  commands"));
assert.ok(texts.includes("25%"), "Disk percent");
for (const asset of assets) {
  assert.ok(asset.startsWith("mods/system-status/"), `Self-contained icon required: ${asset}`);
  await access(new URL(asset, root));
}
assert.equal(new Set(assets).size, 7); // monitor, branch and five metric icons.

texts.length = 0;
view.width = 750;
view.render();
assert.ok(!texts.includes("This computer"));
for (const label of ["CPU", "GPU", "VRAM", "RAM", "DISK", "commands"]) assert.ok(texts.includes(label));

failGpu = true;
timer(cx);
await Promise.all(tasks.splice(0));
assert.equal(view.gpu, null, "Do not retain stale GPU data after command failure");
assert.equal(view.memory.used, 5120000000, "GPU failure must not suppress RAM");
assert.equal(view.refreshing, false);
assert.equal(notifications, 3);
assert.equal(fileURLToPath(root).endsWith("/"), true);

// macOS startup: window() can be null. Missing uname output must not select Linux.
appWindow = null;
localUname = "";
failGpu = false;
calls.length = 0; reads.length = 0;
const mac = new main.namespace.default();
mac.init({}, cx);
await Promise.all(tasks.splice(0));
assert.deepEqual(calls.map(c => c.command), ["uname"]);
assert.deepEqual([...calls[0].args], ["-s"]);
assert.equal(mac.disk, null);

localUname = "Darwin\n";
calls.length = 0;
timer(cx);
await Promise.all(tasks.splice(0));
assert.deepEqual(calls.map(c => c.command).sort(), ["/bin/df", "/usr/bin/vm_stat", "/usr/sbin/ioreg", "/usr/sbin/iostat", "/usr/sbin/sysctl", "uname"]);
assert.equal(reads.length, 0, "No /proc reads on headless macOS");
assert.ok(calls.every(c => c.options.on === undefined && c.options.timeout === 1500));
assert.equal(mac.cpu, 60);
assert.equal(mac.disk.mount, "/System/Volumes/Data", "macOS user data volume, not the sealed system snapshot");
assert.equal(mac.memory.used, 312500 * 16384);
assert.equal(JSON.stringify(mac.gpu), JSON.stringify({load: 12, used: 1e9, total: 8e9})); // Cross-realm object.
calls.length = 0;
timer(cx);
await Promise.all(tasks.splice(0));
assert.ok(!calls.some(c => c.command === "uname"), "Cache the local OS");
assert.ok(!calls.some(c => c.command === "/usr/sbin/sysctl"), "Cache hw.memsize after the first sample");
appWindow = {platform: "macos"};
texts.length = 0;
mac.render();
for (const value of ["60%", "12%", "1.0 GB", "5.1 GB", "⌃⇧P  commands"]) assert.ok(texts.includes(value), value);
console.log("ok: macOS samplers, absolute tool paths, cached RAM total and render");

// Remote spaces: sample the shown space's machine, detecting its OS over that machine.
activeMachine = "linux-host";
calls.length = 0; reads.length = 0;
const remote = new main.namespace.default();
remote.init({}, cx);
await Promise.all(tasks.splice(0));
assert.ok(calls.every(c => c.options.on === "linux-host"), "Remote space runs on its machine");
assert.deepEqual(calls.map(c => c.command), ["uname", "nvidia-smi", "df"]);
assert.ok(reads.length === 2 && reads.every(r => r.on === "linux-host"));
assert.equal(remote.machine, "linux-host");
assert.equal(remote.memory.used, 5120000000);
calls.length = 0;
timer(cx);
await Promise.all(tasks.splice(0));
assert.ok(!calls.some(c => c.command === "uname"), "Cache the remote OS");

activeMachine = "mac-host"; // Switching machines: stale readings hide until the new one samples.
texts.length = 0;
remote.render();
assert.ok(!texts.includes("5.1 GB"), "Never show another machine's readings");
calls.length = 0;
timer(cx);
await Promise.all(tasks.splice(0));
assert.ok(calls.every(c => c.options.on === "mac-host" && c.options.timeout === 3000));
assert.equal(remote.cpu, 60);
assert.equal(remote.gpuName(), "Apple GPU (unified memory)");
console.log("ok: follows the shown space's machine, per-machine OS detection, no stale readings");
console.log("ok: PATH lookup, local scope, nonoverlap, data/render, bundled icons, compact labels and GPU failure");
