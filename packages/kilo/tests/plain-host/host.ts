import type { V1Host } from "@lunchbox-labs/model-profiles-core/v1";
import { fileURLToPath } from "node:url";

/**
 * A host with none of Kilo's renames, experimental agents, path trimming or state fallback, for the tests of the
 * adapter itself. It keeps the names those tests were written with; no package ships this profile.
 */
export const host: V1Host = {
  name: "OpenCode",
  packageName: "@lunchbox-labs/opencode-model-profiles",
  packageRoot: fileURLToPath(new URL("./", import.meta.url)),
  configFile: "opencode.jsonc",
  directoryName: "opencode",
  variables: {
    profile: "OPENCODE_MODEL_PROFILE",
    configDirectory: "OPENCODE_CONFIG_DIR",
    modelsPath: "OPENCODE_MODELS_PATH",
    testHome: "OPENCODE_TEST_HOME",
  },
  modelsUrl: {
    variable: "OPENCODE_MODELS_URL",
    defaultUrl: "https://models.opencode.ai",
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
  loaderVariables: [],
};
