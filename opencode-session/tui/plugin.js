// SPDX-License-Identifier: Apache-2.0
import { createReporterFromEnv } from "./reporter.js";

export const PLUGIN_ID = "herdr.opencode-session.route-reporter";
const ACTIVE_PLUGIN = Symbol.for("herdr.opencode-session.route-reporter.active");

function deactivateActive(scope) {
  const active = scope?.[ACTIVE_PLUGIN];
  if (typeof active !== "function") return;
  try {
    active();
  } catch {}
}

export function defineRouteReporterPlugin({
  Plugin,
  createEffect,
  env = process.env,
  connect,
  reconnectMs,
  maxReconnectMs,
  connectTimeoutMs,
  scope = globalThis,
} = {}) {
  if (!Plugin || typeof Plugin.define !== "function") {
    throw new TypeError("Plugin.define is required");
  }
  if (typeof createEffect !== "function") {
    throw new TypeError("createEffect is required");
  }

  return Plugin.define({
    id: PLUGIN_ID,
    setup(context) {
      // Hot reloads can briefly overlap generations. Retire the previous
      // generation before this one can connect, and make cleanup idempotent.
      deactivateActive(scope);

      const reporter = createReporterFromEnv({
        env,
        connect,
        reconnectMs,
        maxReconnectMs,
        connectTimeoutMs,
      });
      if (!reporter.enabled) return;

      let disposed = false;
      let unsubscribe;
      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        if (scope?.[ACTIVE_PLUGIN] === cleanup) delete scope[ACTIVE_PLUGIN];
        try {
          unsubscribe?.();
        } catch {}
        reporter.dispose();
      };

      scope[ACTIVE_PLUGIN] = cleanup;
      try {
        unsubscribe = context.ui.slot({
          append: "app",
          render() {
            if (disposed) return null;
            createEffect(() => {
              if (disposed) return;
              reporter.observe(context.ui.router.current());
            });
            return null;
          },
        });
      } catch (error) {
        cleanup();
        throw error;
      }
      return cleanup;
    },
  });
}
