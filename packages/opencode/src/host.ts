import type { Host } from "@lunchbox-labs/model-profiles-core";

/** OpenCode 2: its directories, variables, built-in agents and agent keys. */
export const host: Host = {
  name: "OpenCode",
  packageName: "@lunchbox-labs/opencode-model-profiles",
  configFile: "opencode.jsonc",
  directoryName: "opencode",
  variables: {
    profile: "OPENCODE_MODEL_PROFILE",
    configDirectory: "OPENCODE_CONFIG_DIR",
    testHome: "OPENCODE_TEST_HOME",
  },
  builtInAgents: [
    "build",
    "plan",
    "general",
    "explore",
    "compaction",
    "title",
    "summary",
  ],
  agentOnlyKeys: [
    "system",
    "instructions",
    "permissions",
    "disabled",
    "request",
  ],
  variantSeparator: "#",
};
