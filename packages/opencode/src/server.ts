import type { Plugin } from "@opencode/plugin";
import { createServerPlugin } from "@lunchbox-labs/model-profiles-core/v2";
import { host } from "./host.ts";

const plugin = createServerPlugin(host) satisfies Plugin.Plugin;

export default plugin;
