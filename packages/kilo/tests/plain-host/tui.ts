import {
  createTuiPlugin,
  createValueViewer,
} from "@lunchbox-labs/model-profiles-core/v1";
import { host } from "./host.ts";

export default createTuiPlugin(host, async (api) =>
  createValueViewer(api, await import("@opentui/core")),
);
