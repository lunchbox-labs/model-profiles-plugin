import { createServerPlugin } from "@lunchbox-labs/model-profiles-core/v1";
import type { PluginModule } from "@kilocode/plugin";
import { host } from "./host.ts";

const plugin = createServerPlugin(host) satisfies PluginModule;

export default plugin;
