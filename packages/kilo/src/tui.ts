import {
  createTuiPlugin,
  createValueViewer,
} from "@lunchbox-labs/model-profiles-core/v1";
import type { TuiPluginModule } from "@kilocode/plugin/tui";
import { host } from "./host.ts";

const plugin = createTuiPlugin(host, async (api) =>
  createValueViewer(api, await import("@opentui/core")),
) satisfies TuiPluginModule;

export default plugin;
