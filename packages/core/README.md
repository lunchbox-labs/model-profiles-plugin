# Model Profiles core

Internal source shared by [@lunchbox-labs/opencode-model-profiles](../opencode) and [@lunchbox-labs/kilo-model-profiles](../kilo). It is a private workspace package and is never published: each host package's build (tsdown) inlines it into that package's `dist/`.

The core has three entries: the shared logic (models file, profiles, ref resolution and the `/model-config` rows), and one adapter for each plugin API that turns it into a server and a TUI plugin. `@lunchbox-labs/model-profiles-core/v2` is for the OpenCode 2 plugin API, which OpenCode has, and `/v1` for the OpenCode 1 plugin API, which Kilo CLI has. Each host package passes a `Host` profile (its name, config file, directory and variable names and built-in agents) to its adapter's `createServerPlugin` and `createTuiPlugin`, and its bundle holds only that adapter. The core imports host types only, and its one runtime dependency is `jsonc-parser`, which each host package lists in its own `dependencies`, since the bundle imports it.

The wiki's [Developer](https://github.com/lunchbox-labs/model-profiles-plugin/wiki/Developer) page covers the workspace layout.
