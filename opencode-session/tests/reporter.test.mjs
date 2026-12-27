import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { defineRouteReporterPlugin, PLUGIN_ID } from "../tui/plugin.js";
import {
  createReporter,
  createReporterFromEnv,
  routeToEvent,
  SOCKET_ENV,
  validateSocketPath,
} from "../tui/reporter.js";

const execFileAsync = promisify(execFile);
const ACTIVE_PLUGIN = Symbol.for("herdr.opencode-session.route-reporter.active");
const A = sessionID("idle_a");
const B = sessionID("pending_b");
const C = sessionID("switch_c");
const FORK = sessionID("fork_d");

function sessionID(tag) {
  return `ses_${tag}`.padEnd(30, "0").slice(0, 30);
}

function lineFor(route) {
  return route.type === "home" ? '{"type":"home"}' : `{"type":"session","id":"${route.sessionID}"}`;
}

function makePrivateDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "herdr-oc-test-"));
  chmodSync(dir, 0o700);
  return dir;
}

async function waitFor(predicate, label, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${typeof label === "function" ? label() : label}`);
    }
    await sleep(5);
  }
}

async function startReceiver(socketPath) {
  const lines = [];
  const connections = [];
  const sockets = new Set();
  let closed = false;

  const server = net.createServer((socket) => {
    const record = { lines: [], raw: "", closed: false, unterminated: "" };
    connections.push(record);
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk) => {
      record.raw += chunk;
      buffer += chunk;
      while (true) {
        const index = buffer.indexOf("\n");
        if (index === -1) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        record.lines.push(line);
        lines.push(line);
      }
    });
    socket.on("close", () => {
      record.closed = true;
      record.unterminated = buffer;
      sockets.delete(socket);
    });
    socket.on("error", () => {});
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.off("error", onError);
      resolve();
    });
  });
  chmodSync(socketPath, 0o600);
  server.on("error", () => {});

  return {
    socketPath,
    lines,
    connections,
    waitForLines(count, timeout = 2000) {
      return waitFor(
        () => lines.length >= count,
        () => `for ${count} line(s); got ${JSON.stringify(lines)} on ${connections.length} connection(s)`,
        timeout,
      );
    },
    waitForConnections(count, timeout = 2000) {
      return waitFor(
        () => connections.length >= count,
        () => `for ${count} connection(s); got ${connections.length}`,
        timeout,
      );
    },
    async dropClients() {
      const current = connections.slice();
      for (const socket of sockets) socket.destroy();
      await waitFor(
        () => current.every((record) => record.closed),
        "for receiver-side connections to close",
      );
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function withReceiver(fn) {
  const dir = makePrivateDir();
  const socketPath = path.join(dir, "route.sock");
  let receiver;
  try {
    receiver = await startReceiver(socketPath);
    receiver.dir = dir;
    return await fn(receiver);
  } finally {
    await receiver?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function createFakeTui({
  initialRoute = { type: "home" },
  env = {},
  connect,
  reconnectMs,
  maxReconnectMs,
  connectTimeoutMs,
  scope,
} = {}) {
  const dep = { subscribers: new Set() };
  const slots = [];
  const dataSubscriptions = [];
  const access = { client: 0, storage: 0, dataSession: 0, renderer: 0 };
  let currentRoute = initialRoute;
  let activeEffect;
  let activeOwner;
  let mounted = false;
  let cleanupCalls = 0;

  function track() {
    if (!activeEffect) return;
    activeEffect.deps.add(dep);
    dep.subscribers.add(activeEffect);
  }

  function runEffect(effect) {
    if (effect.disposed) return;
    const previous = activeEffect;
    activeEffect = effect;
    try {
      effect.fn();
    } finally {
      activeEffect = previous;
    }
  }

  function createEffect(fn) {
    if (!activeOwner) throw new Error("createEffect must run inside slot render");
    const effect = { fn, deps: new Set(), disposed: false };
    activeOwner.effects.add(effect);
    effect.dispose = () => {
      if (effect.disposed) return;
      effect.disposed = true;
      for (const dependency of effect.deps) dependency.subscribers.delete(effect);
      effect.deps.clear();
      activeOwner?.effects.delete(effect);
    };
    runEffect(effect);
    return effect.dispose;
  }

  function navigate(route) {
    currentRoute = route;
    for (const effect of [...dep.subscribers]) runEffect(effect);
  }

  const context = {
    options: {},
    app: { version: "test", channel: "local" },
    ui: {
      router: {
        current() {
          track();
          return currentRoute;
        },
        navigate,
      },
      slot(claim) {
        if (!claim || claim.append !== "app" || typeof claim.render !== "function") {
          throw new Error("Expected an append: app slot claim with render");
        }
        const record = { claim, active: true, owner: undefined };
        slots.push(record);
        return () => {
          record.active = false;
        };
      },
    },
    data: {
      on(type, handler) {
        dataSubscriptions.push({ type, handler });
        return () => {};
      },
      listen(handler) {
        dataSubscriptions.push({ type: "*", handler });
        return () => {};
      },
      session: new Proxy(
        {},
        {
          get() {
            access.dataSession++;
            throw new Error("Plugin must not read session data");
          },
        },
      ),
    },
    get client() {
      access.client++;
      throw new Error("Plugin must not access the client");
    },
    get storage() {
      access.storage++;
      throw new Error("Plugin must not access storage");
    },
    get renderer() {
      access.renderer++;
      throw new Error("Plugin must not access the renderer");
    },
  };

  const definition = defineRouteReporterPlugin({
    Plugin: { define: (value) => value },
    createEffect,
    env,
    connect,
    reconnectMs,
    maxReconnectMs,
    connectTimeoutMs,
    scope,
  });
  const cleanup = definition.setup(context);

  function mount() {
    if (mounted) return;
    mounted = true;
    for (const record of slots) {
      if (!record.active) continue;
      const owner = { effects: new Set() };
      record.owner = owner;
      const previousOwner = activeOwner;
      activeOwner = owner;
      try {
        const result = record.claim.render({});
        if (result !== null) throw new Error("Slot render must return null");
      } finally {
        activeOwner = previousOwner;
      }
    }
  }

  function unmount() {
    if (!mounted) return;
    mounted = false;
    for (const record of slots) {
      if (!record.owner) continue;
      for (const effect of [...record.owner.effects]) effect.dispose();
      record.owner = undefined;
      record.active = false;
    }
  }

  function callCleanup() {
    cleanupCalls++;
    if (typeof cleanup === "function") cleanup();
  }

  function dispose(order = "cleanup-first") {
    if (order === "cleanup-first") {
      callCleanup();
      unmount();
    } else {
      unmount();
      callCleanup();
    }
  }

  function emitServerEvent(type, properties = {}) {
    const event = { type, properties };
    for (const subscription of [...dataSubscriptions]) {
      if (subscription.type === "*" || subscription.type === type) subscription.handler(event);
    }
  }

  return {
    definition,
    slots,
    dataSubscriptions,
    access,
    mount,
    unmount,
    callCleanup,
    dispose,
    navigate,
    emitServerEvent,
    get cleanup() {
      return cleanup;
    },
    get cleanupCalls() {
      return cleanupCalls;
    },
    get mounted() {
      return mounted;
    },
  };
}

function createFakeSockets() {
  const sockets = [];
  function connect(socketPath) {
    const socket = new EventEmitter();
    socket.path = socketPath;
    socket.writes = [];
    socket.destroyed = false;
    socket.unref = () => {};
    socket.write = (chunk) => {
      if (socket.destroyed) throw new Error("write after destroy");
      socket.writes.push(chunk);
      return true;
    };
    socket.destroy = () => {
      socket.destroyed = true;
    };
    sockets.push(socket);
    return socket;
  }
  return { connect, sockets };
}

test("unsafe or missing endpoints are no-ops and only HERDR_OPENCODE_SOCKET is read", () => {
  const maxPath = "/" + "a".repeat(106);
  assert.equal(Buffer.byteLength(maxPath, "utf8"), 107);
  assert.equal(validateSocketPath(maxPath), maxPath);
  assert.equal(validateSocketPath("/" + "a".repeat(107)), undefined);
  const unicodeMax = "/" + "é".repeat(53);
  assert.equal(Buffer.byteLength(unicodeMax, "utf8"), 107);
  assert.equal(validateSocketPath(unicodeMax), unicodeMax);
  assert.equal(validateSocketPath("/" + "é".repeat(54)), undefined);
  for (const value of [
    undefined,
    null,
    "",
    "relative.sock",
    "./route.sock",
    "/tmp/bad\npath.sock",
    "/tmp/bad\0path.sock",
    "/tmp/\x7f.sock",
    42,
  ]) {
    assert.equal(validateSocketPath(value), undefined);
  }

  let connects = 0;
  const connect = () => {
    connects++;
    throw new Error("invalid endpoint must not connect");
  };
  for (const socketPath of [undefined, "relative.sock", "/tmp/bad\npath.sock", "/" + "a".repeat(107)]) {
    const reporter = createReporter({ socketPath, connect });
    assert.equal(reporter.enabled, false);
    assert.doesNotThrow(() => {
      reporter.observe({ type: "session", sessionID: A });
      reporter.dispose();
      reporter.dispose();
    });
  }
  for (const env of [{}, { [SOCKET_ENV]: "relative.sock" }, { [SOCKET_ENV]: "/tmp/bad\n.sock" }]) {
    const tui = createFakeTui({ initialRoute: { type: "session", sessionID: A }, env, connect });
    assert.equal(tui.slots.length, 0);
    assert.equal(tui.cleanup, undefined);
    assert.doesNotThrow(() => {
      tui.mount();
      tui.navigate({ type: "home" });
      tui.dispose();
    });
  }
  assert.equal(connects, 0);

  const accessed = [];
  const env = new Proxy(
    {
      [SOCKET_ENV]: "/tmp/herdr-private.sock",
      OSC7577_TOKEN: "SECRET_OSC_TOKEN",
      OPENCODE_PASSWORD: "SECRET_PASSWORD",
    },
    {
      get(target, property) {
        accessed.push(String(property));
        return target[property];
      },
    },
  );
  const reporter = createReporterFromEnv({ env, connect });
  assert.equal(reporter.enabled, true);
  assert.deepEqual(accessed, [SOCKET_ENV]);
  assert.equal(connects, 0);
  reporter.dispose();
});

test("route mapping emits exact minimal payloads without reading route metadata", () => {
  const sessionAccessed = [];
  const sessionRoute = new Proxy(
    { type: "session", sessionID: A, prompt: { text: "SECRET_PROMPT" } },
    {
      get(target, property) {
        sessionAccessed.push(String(property));
        return target[property];
      },
    },
  );
  assert.deepEqual(routeToEvent(sessionRoute), { type: "session", id: A });
  assert.deepEqual(sessionAccessed, ["type", "sessionID"]);

  const homeAccessed = [];
  const homeRoute = new Proxy(
    { type: "home", prompt: { text: "SECRET_PROMPT" }, location: { directory: "/secret" } },
    {
      get(target, property) {
        homeAccessed.push(String(property));
        return target[property];
      },
    },
  );
  assert.deepEqual(routeToEvent(homeRoute), { type: "home" });
  assert.deepEqual(homeAccessed, ["type"]);

  const pluginAccessed = [];
  const pluginRoute = new Proxy(
    { type: "plugin", id: "secret.plugin", name: "stats", data: { token: "SECRET_TOKEN" } },
    {
      get(target, property) {
        pluginAccessed.push(String(property));
        return target[property];
      },
    },
  );
  assert.equal(routeToEvent(pluginRoute), undefined);
  assert.deepEqual(pluginAccessed, ["type"]);

  for (const bad of [
    undefined,
    null,
    {},
    { type: "other" },
    { type: "session" },
    { type: "session", sessionID: 123 },
    { type: "session", sessionID: "other" },
    { type: "session", sessionID: "ses_bad\n" },
    { type: "session", sessionID: "ses_bad id" },
    { type: "session", sessionID: `ses_${"a".repeat(129)}` },
  ]) {
    assert.equal(routeToEvent(bad), undefined);
  }
  assert.deepEqual(routeToEvent({ type: "session", sessionID: "ses_a" }), { type: "session", id: "ses_a" });
});

test("synthetic TUI lifecycle reports routes over one stream and disposes cleanly", async () => {
  await withReceiver(async (receiver) => {
    const tui = createFakeTui({
      initialRoute: { type: "session", sessionID: A },
      env: { [SOCKET_ENV]: receiver.socketPath },
    });
    try {
      assert.equal(tui.definition.id, PLUGIN_ID);
      assert.equal(tui.slots.length, 1);
      tui.mount();
      await receiver.waitForLines(1);

      // Tool/background activity and same-route metadata updates do not report.
      tui.emitServerEvent("message.part.updated", {
        sessionID: A,
        output: "SECRET_TOOL_OUTPUT",
      });
      tui.emitServerEvent("session.created", { id: sessionID("other_e"), title: "SECRET_TITLE" });
      tui.navigate({ type: "session", sessionID: A, prompt: { text: "SECRET_SAME_ROUTE" } });
      await sleep(40);
      assert.deepEqual(receiver.lines, [lineFor({ type: "session", sessionID: A })]);

      const leakyHome = {
        type: "home",
        get prompt() {
          tui.access.prompt = (tui.access.prompt ?? 0) + 1;
          throw new Error("Plugin must not read home prompt");
        },
      };
      tui.navigate(leakyHome);

      const pendingB = {
        type: "session",
        sessionID: B,
        get prompt() {
          tui.access.prompt = (tui.access.prompt ?? 0) + 1;
          throw new Error("Plugin must not read pending prompt");
        },
      };
      tui.navigate(pendingB);
      tui.navigate({ type: "session", sessionID: A });
      tui.navigate({ type: "session", sessionID: FORK });
      tui.navigate({ type: "session", sessionID: C });
      await receiver.waitForLines(6);

      const leakyPlugin = {
        type: "plugin",
        id: "secret.plugin",
        name: "stats",
        get data() {
          tui.access.pluginData = (tui.access.pluginData ?? 0) + 1;
          throw new Error("Plugin must not read plugin route data");
        },
      };
      tui.navigate(leakyPlugin);
      tui.navigate({ type: "session", sessionID: C });
      await sleep(40);
      assert.equal(receiver.lines.length, 6);

      const expected = [
        `{"type":"session","id":"${A}"}`,
        '{"type":"home"}',
        `{"type":"session","id":"${B}"}`,
        `{"type":"session","id":"${A}"}`,
        `{"type":"session","id":"${FORK}"}`,
        `{"type":"session","id":"${C}"}`,
      ];
      assert.deepEqual(receiver.lines, expected);
      assert.equal(receiver.connections.length, 1, "events must share one persistent connection");
      assert.deepEqual(receiver.connections[0].lines, expected);

      tui.dispose("cleanup-first");
      tui.callCleanup();
      assert.equal(tui.cleanupCalls, 2);
      await waitFor(() => receiver.connections[0].closed, "for cleanup to close the stream");
      tui.navigate({ type: "session", sessionID: A });
      tui.navigate({ type: "home" });
      await sleep(80);
      assert.deepEqual(receiver.lines, expected);
      assert.equal(receiver.connections.length, 1);
      assert.equal(receiver.connections[0].unterminated, "");
      assert.equal(tui.dataSubscriptions.length, 0);
      assert.equal(tui.access.client, 0);
      assert.equal(tui.access.storage, 0);
      assert.equal(tui.access.dataSession, 0);
      assert.equal(tui.access.renderer, 0);
      assert.equal(tui.access.prompt, undefined);
      assert.equal(tui.access.pluginData, undefined);
      const raw = receiver.connections[0].raw;
      assert.equal(raw.endsWith("\n"), true);
      for (const secret of ["SECRET", "secret.plugin", "location"]) {
        assert.equal(raw.includes(secret), false, `leaked ${secret}`);
      }
    } finally {
      tui.dispose("cleanup-first");
    }
  });
});

test("persistent stream reconnects, resyncs the current route, and stops on dispose", async () => {
  await withReceiver(async (receiver) => {
    const tui = createFakeTui({
      initialRoute: { type: "session", sessionID: A },
      env: { [SOCKET_ENV]: receiver.socketPath },
      reconnectMs: 30,
      maxReconnectMs: 60,
    });
    try {
      tui.mount();
      await receiver.waitForLines(1);
      tui.navigate({ type: "session", sessionID: B });
      await receiver.waitForLines(2);
      assert.equal(receiver.connections.length, 1);
      assert.deepEqual(receiver.lines, [
        `{"type":"session","id":"${A}"}`,
        `{"type":"session","id":"${B}"}`,
      ]);

      await receiver.dropClients();
      await receiver.waitForConnections(2);
      await receiver.waitForLines(3);
      assert.deepEqual(receiver.lines, [
        `{"type":"session","id":"${A}"}`,
        `{"type":"session","id":"${B}"}`,
        `{"type":"session","id":"${B}"}`,
      ]);
      assert.deepEqual(receiver.connections[1].lines, [`{"type":"session","id":"${B}"}`]);

      await receiver.dropClients();
      tui.navigate({ type: "home" });
      await receiver.waitForConnections(3);
      await receiver.waitForLines(4);
      assert.deepEqual(receiver.lines, [
        `{"type":"session","id":"${A}"}`,
        `{"type":"session","id":"${B}"}`,
        `{"type":"session","id":"${B}"}`,
        '{"type":"home"}',
      ]);
      assert.deepEqual(receiver.connections[2].lines, ['{"type":"home"}']);
      await sleep(60);
      assert.equal(receiver.lines.length, 4, "connected duplicate state must not be resent");

      tui.dispose();
      await waitFor(() => receiver.connections[2].closed, "for dispose to close the final stream");
      const connectionCount = receiver.connections.length;
      await sleep(100);
      assert.equal(receiver.connections.length, connectionCount);
      assert.equal(receiver.lines.length, 4);
    } finally {
      tui.dispose();
    }
  });
});

test("reporter retries after an absent receiver appears without crashing", async () => {
  const dir = makePrivateDir();
  const socketPath = path.join(dir, "late.sock");
  let receiver;
  let tui;
  try {
    tui = createFakeTui({
      initialRoute: { type: "session", sessionID: A },
      env: { [SOCKET_ENV]: socketPath },
      reconnectMs: 15,
      maxReconnectMs: 30,
      connectTimeoutMs: 100,
    });
    tui.mount();
    await sleep(60);
    receiver = await startReceiver(socketPath);
    await receiver.waitForLines(1, 1500);
    assert.deepEqual(receiver.lines, [`{"type":"session","id":"${A}"}`]);
    tui.dispose();
    tui = undefined;
  } finally {
    tui?.dispose();
    await receiver?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("latest route wins while connecting and a stalled connect is retried", async () => {
  const { connect, sockets } = createFakeSockets();
  const socketPath = "/tmp/herdr-opencode-connect-test.sock";
  const tui = createFakeTui({
    initialRoute: { type: "home" },
    env: { [SOCKET_ENV]: socketPath },
    connect,
    reconnectMs: 15,
    maxReconnectMs: 30,
    connectTimeoutMs: 40,
  });
  try {
    tui.mount();
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].path, socketPath);
    tui.navigate({ type: "session", sessionID: A });
    tui.navigate({ type: "home" });
    tui.navigate({ type: "session", sessionID: B });
    assert.deepEqual(sockets[0].writes, [], "pending route is not written before connect");

    await waitFor(() => sockets.length >= 2, "for connect timeout to retry");
    assert.equal(sockets[0].destroyed, true);
    sockets[0].emit("connect");
    assert.deepEqual(sockets[0].writes, [], "stale timed-out socket must not write");

    sockets[1].emit("connect");
    assert.deepEqual(sockets[1].writes, [`{"type":"session","id":"${B}"}\n`]);
    tui.navigate({ type: "session", sessionID: A });
    assert.deepEqual(sockets[1].writes, [
      `{"type":"session","id":"${B}"}\n`,
      `{"type":"session","id":"${A}"}\n`,
    ]);

    tui.dispose();
    assert.equal(sockets[1].destroyed, true);
    await sleep(60);
    assert.equal(sockets.length, 2, "dispose must stop reconnects");
  } finally {
    tui.dispose();
  }
});

test("A -> home -> pending B followed by immediate dispose emits no stale event", async () => {
  await withReceiver(async (receiver) => {
    const tui = createFakeTui({
      initialRoute: { type: "session", sessionID: A },
      env: { [SOCKET_ENV]: receiver.socketPath },
      reconnectMs: 40,
      maxReconnectMs: 80,
    });
    try {
      tui.mount();
      tui.navigate({ type: "home" });
      tui.navigate({ type: "session", sessionID: B });
      tui.dispose();
      await sleep(100);
      assert.deepEqual(receiver.lines, []);
      for (const record of receiver.connections) {
        assert.equal(record.closed, true);
        assert.equal(record.raw, "", "disposed route must never be written");
        assert.equal(record.unterminated, "");
      }
      const afterDispose = receiver.connections.length;
      tui.navigate({ type: "session", sessionID: A });
      tui.navigate({ type: "home" });
      await sleep(80);
      assert.deepEqual(receiver.lines, []);
      assert.equal(receiver.connections.length, afterDispose, "late routes must not reconnect");
    } finally {
      tui.dispose();
    }
  });
});

test("startup with --session reports only the resolved session once the app slot mounts", async () => {
  await withReceiver(async (receiver) => {
    const tui = createFakeTui({
      initialRoute: { type: "home" },
      env: { [SOCKET_ENV]: receiver.socketPath },
    });
    try {
      // OpenCode keeps the app slot unmounted until startup resolution; its
      // onMount navigation to --session happens before the slot mounts.
      assert.equal(tui.slots.length, 1);
      assert.equal(tui.mounted, false);
      tui.navigate({ type: "session", sessionID: A });
      await sleep(30);
      assert.deepEqual(receiver.lines, []);

      tui.mount();
      await receiver.waitForLines(1);
      await sleep(40);
      assert.deepEqual(receiver.lines, [`{"type":"session","id":"${A}"}`]);
      assert.equal(receiver.connections.length, 1);

      tui.navigate({ type: "home" });
      await receiver.waitForLines(2);
      assert.deepEqual(receiver.lines, [
        `{"type":"session","id":"${A}"}`,
        '{"type":"home"}',
      ]);
    } finally {
      tui.dispose();
    }
  });
});

test("startup transient home is replaced by session before connect without losing later home", async () => {
  const { connect, sockets } = createFakeSockets();
  const tui = createFakeTui({
    initialRoute: { type: "home" },
    env: { [SOCKET_ENV]: "/tmp/herdr-opencode-startup-test.sock" },
    connect,
    reconnectMs: 50,
    maxReconnectMs: 100,
    connectTimeoutMs: 500,
  });
  try {
    tui.mount();
    assert.equal(sockets.length, 1);
    tui.navigate({ type: "session", sessionID: A });
    assert.deepEqual(sockets[0].writes, []);
    sockets[0].emit("connect");
    assert.deepEqual(sockets[0].writes, [`{"type":"session","id":"${A}"}\n`]);

    tui.navigate({ type: "home" });
    assert.deepEqual(sockets[0].writes, [
      `{"type":"session","id":"${A}"}\n`,
      '{"type":"home"}\n',
    ]);
  } finally {
    tui.dispose();
  }
});

test("route changes while disconnected reconnect with only the latest route", async () => {
  const { connect, sockets } = createFakeSockets();
  const tui = createFakeTui({
    initialRoute: { type: "session", sessionID: A },
    env: { [SOCKET_ENV]: "/tmp/herdr-opencode-disconnected-test.sock" },
    connect,
    reconnectMs: 25,
    maxReconnectMs: 50,
    connectTimeoutMs: 500,
  });
  try {
    tui.mount();
    assert.equal(sockets.length, 1);
    sockets[0].emit("connect");
    assert.deepEqual(sockets[0].writes, [`{"type":"session","id":"${A}"}\n`]);

    sockets[0].emit("close");
    assert.equal(sockets[0].destroyed, true);
    tui.navigate({ type: "home" });
    tui.navigate({ type: "session", sessionID: B });
    tui.navigate({ type: "session", sessionID: C });
    await waitFor(() => sockets.length === 2, "for reconnect after receiver close");
    assert.deepEqual(sockets[1].writes, [], "route is only written after reconnect");
    sockets[1].emit("connect");
    assert.deepEqual(sockets[1].writes, [`{"type":"session","id":"${C}"}\n`]);
  } finally {
    tui.dispose();
  }
});

test("cleanup-first and unmount-first disposal emit no exit or stale event", async () => {
  await withReceiver(async (receiver) => {
    const env = { [SOCKET_ENV]: receiver.socketPath };
    const first = createFakeTui({
      initialRoute: { type: "session", sessionID: A },
      env,
      reconnectMs: 30,
      maxReconnectMs: 60,
    });
    try {
      first.mount();
      await receiver.waitForLines(1);
      first.callCleanup();
      first.navigate({ type: "home" });
      first.navigate({ type: "session", sessionID: B });
      first.unmount();
      first.callCleanup();
      await sleep(60);
      assert.deepEqual(receiver.lines, [`{"type":"session","id":"${A}"}`]);
      assert.equal(first.cleanupCalls, 2);
    } finally {
      first.dispose();
    }

    const second = createFakeTui({
      initialRoute: { type: "session", sessionID: C },
      env,
      reconnectMs: 30,
      maxReconnectMs: 60,
    });
    try {
      second.mount();
      await receiver.waitForLines(2);
      second.unmount();
      second.callCleanup();
      second.callCleanup();
      second.navigate({ type: "home" });
      await sleep(60);
      assert.deepEqual(receiver.lines, [
        `{"type":"session","id":"${A}"}`,
        `{"type":"session","id":"${C}"}`,
      ]);
      assert.equal(second.cleanupCalls, 2);
    } finally {
      second.dispose("unmount-first");
    }
  });
});

test("hot reload retires the old generation and ignores its late route changes", async () => {
  await withReceiver(async (receiver) => {
    const env = { [SOCKET_ENV]: receiver.socketPath };
    const scope = {};
    const first = createFakeTui({
      initialRoute: { type: "session", sessionID: A },
      env,
      scope,
      reconnectMs: 20,
      maxReconnectMs: 40,
    });
    let second;
    try {
      first.mount();
      await receiver.waitForLines(1);
      assert.deepEqual(receiver.lines, [`{"type":"session","id":"${A}"}`]);

      // New generation starts before the old slot is unmounted.
      second = createFakeTui({
        initialRoute: { type: "session", sessionID: B },
        env,
        scope,
        reconnectMs: 20,
        maxReconnectMs: 40,
      });
      await waitFor(() => receiver.connections[0].closed, "for new generation to retire old socket");
      first.navigate({ type: "home" });
      first.navigate({ type: "session", sessionID: C });
      await sleep(40);
      assert.deepEqual(receiver.lines, [`{"type":"session","id":"${A}"}`]);

      second.mount();
      await receiver.waitForLines(2);
      assert.deepEqual(receiver.lines, [
        `{"type":"session","id":"${A}"}`,
        `{"type":"session","id":"${B}"}`,
      ]);

      // An old generation's late runtime cleanup must not disable the new one.
      first.unmount();
      first.callCleanup();
      second.navigate({ type: "session", sessionID: C });
      await receiver.waitForLines(3);
      assert.deepEqual(receiver.lines, [
        `{"type":"session","id":"${A}"}`,
        `{"type":"session","id":"${B}"}`,
        `{"type":"session","id":"${C}"}`,
      ]);
    } finally {
      first.dispose();
      second?.dispose();
    }
  });
});

test("hot reload cancels an old generation's in-flight socket before it can write", () => {
  const { connect, sockets } = createFakeSockets();
  const env = { [SOCKET_ENV]: "/tmp/herdr-opencode-reload-test.sock" };
  const scope = {};
  const first = createFakeTui({
    initialRoute: { type: "session", sessionID: A },
    env,
    scope,
    connect,
    reconnectMs: 20,
    maxReconnectMs: 40,
    connectTimeoutMs: 500,
  });
  let second;
  try {
    first.mount();
    assert.equal(sockets.length, 1);
    second = createFakeTui({
      initialRoute: { type: "session", sessionID: B },
      env,
      scope,
      connect,
      reconnectMs: 20,
      maxReconnectMs: 40,
      connectTimeoutMs: 500,
    });
    assert.equal(sockets[0].destroyed, true);
    second.mount();
    assert.equal(sockets.length, 2);

    sockets[0].emit("connect");
    assert.deepEqual(sockets[0].writes, []);
    sockets[1].emit("connect");
    assert.deepEqual(sockets[1].writes, [`{"type":"session","id":"${B}"}\n`]);

    first.unmount();
    first.callCleanup();
    second.navigate({ type: "session", sessionID: C });
    assert.deepEqual(sockets[1].writes, [
      `{"type":"session","id":"${B}"}\n`,
      `{"type":"session","id":"${C}"}\n`,
    ]);
    second.dispose();
    assert.equal(sockets[1].destroyed, true);
  } finally {
    first.dispose();
    second?.dispose();
  }
});

test("slot registration failure cleans up active plugin state", () => {
  const scope = {};
  const definition = defineRouteReporterPlugin({
    Plugin: { define: (value) => value },
    createEffect: () => {},
    env: { [SOCKET_ENV]: "/tmp/herdr-opencode-slot-test.sock" },
    scope,
  });
  assert.throws(
    () =>
      definition.setup({
        ui: {
          slot() {
            throw new Error("slot failed");
          },
          router: {
            current() {
              throw new Error("must not observe routes");
            },
          },
        },
      }),
    /slot failed/,
  );
  assert.equal(Object.prototype.hasOwnProperty.call(scope, ACTIVE_PLUGIN), false);
});

test("plugin entrypoint works when the package is copied into an OpenCode plugin directory", async () => {
  const dir = makePrivateDir();
  try {
    const pluginDir = path.join(dir, "herdr-resume");
    cpSync(fileURLToPath(new URL("../tui", import.meta.url)), pluginDir, { recursive: true });

    const opencodePlugin = path.join(dir, "node_modules", "@opencode", "plugin");
    mkdirSync(opencodePlugin, { recursive: true });
    writeFileSync(
      path.join(opencodePlugin, "package.json"),
      JSON.stringify({ name: "@opencode/plugin", type: "module", exports: { "./tui": "./tui.js" } }),
    );
    writeFileSync(
      path.join(opencodePlugin, "tui.js"),
      "export const Plugin = { define: (value) => value };\n",
    );

    const solid = path.join(dir, "node_modules", "solid-js");
    mkdirSync(solid, { recursive: true });
    writeFileSync(
      path.join(solid, "package.json"),
      JSON.stringify({ name: "solid-js", type: "module", exports: "./index.js" }),
    );
    writeFileSync(path.join(solid, "index.js"), "export const createEffect = (fn) => fn();\n");

    const entry = pathToFileURL(path.join(pluginDir, "tui.js"));
    entry.searchParams.set("entrypoint-test", "1");
    const module = await import(entry.href);
    assert.equal(module.default.id, PLUGIN_ID);
    assert.equal(typeof module.default.setup, "function");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pending reconnect and connect timers are unrefed and do not hold the process", async () => {
  const dir = makePrivateDir();
  const socketPath = path.join(dir, "missing.sock");
  const reporter = new URL("../tui/reporter.js", import.meta.url);
  const reporterPath = fileURLToPath(reporter);
  const missingScript = `
    const { createReporter } = await import(${JSON.stringify(reporter.href)});
    const reporter = createReporter({
      socketPath: ${JSON.stringify(socketPath)},
      reconnectMs: 20,
      maxReconnectMs: 40,
      connectTimeoutMs: 100,
    });
    reporter.observe({ type: "session", sessionID: ${JSON.stringify(A)} });
  `;
  const hangingScript = `
    import { EventEmitter } from "node:events";
    const { createReporter } = await import(${JSON.stringify(reporter.href)});
    const reporter = createReporter({
      socketPath: ${JSON.stringify(socketPath)},
      reconnectMs: 20,
      maxReconnectMs: 40,
      connectTimeoutMs: 1000,
      connect() {
        const socket = new EventEmitter();
        socket.write = () => true;
        socket.destroy = () => {};
        socket.unref = () => {};
        return socket;
      },
    });
    reporter.observe({ type: "session", sessionID: ${JSON.stringify(A)} });
  `;
  try {
    assert.equal(typeof reporterPath, "string");
    for (const script of [missingScript, hangingScript]) {
      const started = Date.now();
      const result = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
        timeout: 3000,
      });
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
      assert.ok(Date.now() - started < 2500, "child process hung on unrefed socket work");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
