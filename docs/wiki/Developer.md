# Developer documentation

For contributors and maintainers working on Model Profiles:

- [Workspace layout](#workspace-layout): the private core and the two host packages.
- [Local builds and checks](#build-a-local-package): local builds, tests for each host and compatibility checks.
- [Publishing](Publishing): trusted publisher setup and the release workflow.

The plugin's state machines are documented in [docs/state-machines.md](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/docs/state-machines.md). These wiki pages are published from [docs/wiki](https://github.com/lunchbox-labs/model-profiles-plugin/tree/main/docs/wiki) on every push to `main` that changes them; change them there.

The repository's [AGENTS.md](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/AGENTS.md) and linked shared standards remain the authoritative machine instructions. [User documentation](Home#user-documentation) covers installation and everyday use.

## Workspace layout

The repository is an npm workspace with one lockfile. All three packages share one version. The two host packages are released together; the core is private source that each host package's build inlines, and it is never published.

| Directory | Package | Contents |
| --- | --- | --- |
| `packages/core` | `@lunchbox-labs/model-profiles-core` (private) | The shared logic and `Host` profile type, and one adapter per plugin API, each with `createServerPlugin` and `createTuiPlugin` |
| `packages/opencode` | `@lunchbox-labs/opencode-model-profiles` | OpenCode's `Host` profile, the server and TUI entries, `schema.json` and an example |
| `packages/kilo` | `@lunchbox-labs/kilo-model-profiles` | Kilo's `Host` profile, the server and TUI entries, `schema.json` and an example |

The root holds the shared tooling (TypeScript, tsdown, ESLint, Prettier and the test runner), the build config `tsdown.config.mjs`, the [release validation script](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/scripts/validate-release.mjs) and the tests that cover several packages: `tests/package.integration.ts` and `tests/release.test.mjs`.

The two hosts have different plugin APIs, so the core has three parts. `packages/core/src` is the shared logic: the models file, profiles, ref resolution, the saved selection and the `/model-config` rows. `packages/core/src/v2` adapts it to the OpenCode 2 plugin API, which OpenCode has, and `packages/core/src/v1` to the OpenCode 1 plugin API, which Kilo CLI has. The adapters are named after the API, not the host: another host with either API would reuse its adapter with a profile of its own. The shared part names no host package, and an adapter never imports the other one.

A host package only describes its host in `src/host.ts`: its name, config file, directory and variable names, built-in agents, and hooks such as Kilo's renamed and experimental agents, extra provider variables and organization. Its `server.ts` and `tui.ts` pass that profile to its adapter (`@lunchbox-labs/model-profiles-core/v2` or `/v1`). Behaviour belongs in the core, in the shared part when both APIs can use it; prefer data in the profile over host checks in the core. The core imports host types only (`import type`), so it has no runtime dependency on either host, and `jsonc-parser` is its one dependency. Each host package lists `jsonc-parser` in its own `dependencies` at the same caret range, because the bundled core imports it. Neither the core nor the host packages have peer dependencies.

The host packages don't name the core in their manifests. npm links every workspace package into the root `node_modules`, and the core's `exports` point at its TypeScript source, so imports of `@lunchbox-labs/model-profiles-core` resolve to `packages/core/src` and the core needs no build of its own. Each host package's `npm run build` runs tsdown with the root `tsdown.config.mjs`: it builds the `server` and `tui` entries to `dist/server.js`, `dist/tui.js` and their `.d.ts` files (ESM for Node 22.18), inlines the core's JavaScript and types, and keeps every other import external: Node built-ins, `jsonc-parser` and the host's `@opencode/*` or `@kilocode/*` types. Only the adapter the host imports is bundled. The core goes into one shared chunk in `dist/` that both entries import, so the server and TUI entries share one copy of its module state, as separate per-file output did. The build fails if any code from `node_modules` would be inlined.

Typechecking and lint read the core's source through the same workspace link. Each adapter is typed against its own hosts: the core's `tsconfig.json` checks the shared part and `src/v2` against the OpenCode 2 types the core installs, and `packages/core/src/v1/tsconfig.json`, which extends the Kilo package's, checks `src/v1` against `@kilocode/plugin` and the `@opentui/*` copies Kilo pins. The core's `typecheck` runs both. The package scripts run the root TypeScript, since a dependency installs an older TypeScript in `packages/kilo/node_modules`. The tests import the core's source, so `npm test` needs no build.

## Build a local package

Use the committed npm lockfile. CI uses Node 24; the packages require Node 22.18 or later.

```sh
npm ci
npm run build
npm pack --workspace packages/opencode --workspace packages/kilo
```

`npm run build` builds the OpenCode and Kilo packages, each with the core inlined. Install a host package's tarball into a separate directory, and register that installed host package's absolute directory with its host: under `plugins` in `opencode.jsonc`, or under `plugin` in both `kilo.jsonc` and Kilo's `tui.jsonc`. The host selects the corresponding server or TUI export. This exercises a local candidate without publishing it.

## Package shape

Each host package has a server plugin (the root and `./server` exports) that resolves each agent's `modelRef` and handles fallbacks, and a TUI plugin (`./tui`) for `/model-config` and fallback toasts. On OpenCode the server plugin sets agent models in an agent transform, adds ref settings in session hooks, and answers the TUI plugin over a plugin RPC contract. On Kilo it resolves refs in the `config` hook and publishes what it applied in its own `plugin` entry's options, which the TUI reads. [AGENTS.md](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/AGENTS.md) describes the contracts these hooks keep. Each host package ships its own `schema.json` for editor validation of `models.jsonc`, with that host's built-in agents.

## Checks

Run these from the repository root. Each covers every package unless it names a host.

| Command | Coverage |
| --- | --- |
| `npm run check` | Typechecking, lint, formatting and unit tests |
| `npm test` | Unit tests of every package, the release script tests |
| `npm run test:opencode` | The OpenCode package's tests: its profile, and the OpenCode 2 adapter driven through fakes of OpenCode's server and TUI contexts |
| `npm run test:kilo` | The Kilo package's tests: the OpenCode 1 adapter and most shared behaviour, and Kilo's directories, variables, agents and organization |
| `npm run test:render` | The value view of each host against that host's OpenTUI version, in OpenTUI's test renderer. Needs Bun; not part of CI |
| `npm run test:native` | The packed OpenCode package in a real OpenCode server, driven through its HTTP API: loading, refs on the config's agents, `builtins`, a pick and an edited `models.jsonc`. Installs the `@opencode/cli` platform package; `OPENCODE_TEST_VERSION` is `floor`, `latest-compatible` (the default) or an exact version |
| `npm run test:package` | Packed tarballs: installing each host package on its own outside the workspace, the server and TUI exports and declarations, and that the core is inlined once and never named or installed |

Run `npm test` for a change to the core, since it reaches both hosts. Tests should protect observable behavior, safety boundaries and host contracts. The [shared standards](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/common.md#meaningful-tests) define the testing policy.

## Host compatibility

Each host package keeps its supported range and floor next to its tests: [packages/opencode/tests/opencode.json](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/packages/opencode/tests/opencode.json) (OpenCode 2.4.x, from 2.4.3) and [packages/kilo/tests/kilo.json](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/packages/kilo/tests/kilo.json) (Kilo `>=7.8.27 <7.9.0`). Its host dev dependencies (`@opencode/*` or `@kilocode/*`) share one exact version inside that range. Its `@opentui/*` and `solid-js` dev dependencies stay on the versions that host bundles, because the host gives a plugin's imports of them its own copies: 0.9.9 for OpenCode and 0.5.11 for Kilo. The baseline tests, [opencode-baseline.test.mjs](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/packages/opencode/tests/opencode-baseline.test.mjs) and [kilo-baseline.test.mjs](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/packages/kilo/tests/kilo-baseline.test.mjs), check these against the manifest and what npm resolved in the lockfile, so update them only together with the supported range. The core's type-only dev dependencies are OpenCode's, for the shared part and the OpenCode 2 adapter, plus Kilo's plugin and SDK for the OpenCode 1 adapter. The built-in agent names in each host's `src/host.ts` and `schema.json` also follow the supported host. No host runtime engine restriction is declared.

Other dependencies use version ranges, and `package-lock.json` decides what CI installs. Shared tooling at the root uses `^`, except TypeScript and Prettier, which use `~` because their minor releases change type checking and formatting. Third-party runtime dependencies use `^`. The exact pins are the host-matched dev dependencies above, and the npm version in the Release workflow's publish job.

[Check CI](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/.github/workflows/check.yml) runs the unit and package tests of every package on Linux and Windows for every pull request and push to `main`, and the static checks on Linux.
