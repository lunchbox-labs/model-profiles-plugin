import {
  createTuiPlugin,
  createValueViewer,
} from "@lunchbox-labs/model-profiles-core/v2";
import type { Plugin } from "@opencode/plugin/tui";
import { host } from "./host.ts";

const plugin = createTuiPlugin(host, async (context) =>
  createValueViewer(context, await import("@opentui/core")),
) satisfies Plugin.Definition;

export default plugin;
