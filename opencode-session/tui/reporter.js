// SPDX-License-Identifier: Apache-2.0
import net from "node:net";
import path from "node:path";

export const SOCKET_ENV = "HERDR_OPENCODE_SOCKET";
export const MAX_UNIX_SOCKET_PATH_BYTES = 107;
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_-]{1,128}$/;
export const DEFAULT_RECONNECT_MS = 100;
export const MAX_RECONNECT_MS = 1000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 1000;

export function validateSocketPath(value) {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (/[\x00-\x1f\x7f]/.test(value)) return undefined;
  if (!path.isAbsolute(value)) return undefined;
  if (Buffer.byteLength(value, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) return undefined;
  return value;
}

export function routeToEvent(route) {
  if (!route || typeof route !== "object") return undefined;
  const type = route.type;
  if (type === "home") return { type: "home" };
  if (type === "session") {
    const id = route.sessionID;
    if (typeof id !== "string" || !SESSION_ID_PATTERN.test(id)) return undefined;
    return { type: "session", id };
  }
  return undefined;
}

function eventKey(event) {
  return event.type === "home" ? "home" : `session:${event.id}`;
}

function disabledReporter() {
  return {
    enabled: false,
    observe() {},
    dispose() {},
  };
}

function defaultConnect(socketPath) {
  return net.createConnection({ path: socketPath });
}

function positiveNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function createReporter({
  socketPath,
  connect = defaultConnect,
  reconnectMs = DEFAULT_RECONNECT_MS,
  maxReconnectMs = MAX_RECONNECT_MS,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
} = {}) {
  const endpoint = validateSocketPath(socketPath);
  if (!endpoint) return disabledReporter();

  const openSocket = typeof connect === "function" ? connect : defaultConnect;
  const minRetry = positiveNumber(reconnectMs, DEFAULT_RECONNECT_MS);
  const maxRetry = Math.max(minRetry, positiveNumber(maxReconnectMs, MAX_RECONNECT_MS));
  const connectTimeout = positiveNumber(connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);

  let disposed = false;
  let current;
  let socket;
  let connected = false;
  let lastSentKey;
  let reconnectTimer;
  let connectTimer;
  let connectTimerClient;
  let reconnectDelay = minRetry;

  function clearReconnect() {
    if (reconnectTimer === undefined) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }

  function clearConnectTimer(client) {
    if (connectTimer === undefined) return;
    if (client !== undefined && connectTimerClient !== client) return;
    clearTimeout(connectTimer);
    connectTimer = undefined;
    connectTimerClient = undefined;
  }

  function scheduleReconnect() {
    if (disposed || reconnectTimer !== undefined || socket || !current) return;
    const delay = reconnectDelay;
    reconnectDelay = Math.min(maxRetry, reconnectDelay * 2);
    const timer = setTimeout(() => {
      reconnectTimer = undefined;
      if (disposed || socket || !current) return;
      openConnection();
    }, delay);
    timer.unref?.();
    reconnectTimer = timer;
  }

  function sendCurrent() {
    if (disposed || !current) return;
    const client = socket;
    if (!client || !connected) return;
    if (lastSentKey === current.key) return;

    const event = current.event;
    const key = current.key;
    try {
      lastSentKey = key;
      client.write(`${JSON.stringify(event)}\n`);
    } catch {
      lastSentKey = undefined;
      dropConnection(client);
    }
  }

  function dropConnection(client) {
    if (socket !== client) return;
    socket = undefined;
    connected = false;
    lastSentKey = undefined;
    clearConnectTimer(client);
    try {
      client.destroy?.();
    } catch {}
    if (!disposed) scheduleReconnect();
  }

  function openConnection() {
    if (disposed || socket || !current) return;

    let client;
    try {
      client = openSocket(endpoint);
    } catch {
      scheduleReconnect();
      return;
    }
    if (!client || typeof client.on !== "function" || typeof client.write !== "function") {
      try {
        client?.destroy?.();
      } catch {}
      scheduleReconnect();
      return;
    }

    socket = client;
    connected = false;
    lastSentKey = undefined;
    try {
      client.unref?.();
    } catch {}

    const timer = setTimeout(() => {
      if (socket === client && !connected) dropConnection(client);
    }, connectTimeout);
    timer.unref?.();
    connectTimer = timer;
    connectTimerClient = client;

    client.on("connect", () => {
      if (disposed || socket !== client) {
        try {
          client.destroy?.();
        } catch {}
        return;
      }
      clearConnectTimer(client);
      connected = true;
      reconnectDelay = minRetry;
      // A route that changed while connecting arrives as the current route,
      // never as a queued stale startup route.
      sendCurrent();
    });
    client.on("error", () => dropConnection(client));
    client.on("end", () => dropConnection(client));
    client.on("close", () => dropConnection(client));
    client.on("data", () => {});
  }

  function observe(route) {
    if (disposed) return;
    const event = routeToEvent(route);
    if (!event) return;

    const key = eventKey(event);
    if (current?.key === key) {
      if (!socket && reconnectTimer === undefined) openConnection();
      return;
    }

    current = { event, key };
    if (connected) {
      sendCurrent();
    } else if (!socket && reconnectTimer === undefined) {
      openConnection();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    current = undefined;
    clearReconnect();
    clearConnectTimer();
    const client = socket;
    socket = undefined;
    connected = false;
    lastSentKey = undefined;
    try {
      client?.destroy?.();
    } catch {}
  }

  return { enabled: true, observe, dispose };
}

export function createReporterFromEnv({
  env = process.env,
  connect,
  reconnectMs,
  maxReconnectMs,
  connectTimeoutMs,
} = {}) {
  return createReporter({
    socketPath: env?.[SOCKET_ENV],
    connect,
    reconnectMs,
    maxReconnectMs,
    connectTimeoutMs,
  });
}
