// SPDX-License-Identifier: Apache-2.0
import { Plugin } from "@opencode/plugin/tui";
import { createEffect } from "solid-js";
import { defineRouteReporterPlugin } from "./plugin.js";

export default defineRouteReporterPlugin({ Plugin, createEffect, env: process.env });
