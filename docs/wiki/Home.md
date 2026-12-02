# Model Profiles

Choose agent models by name: give each agent a `modelRef`, map refs to models in one `models.jsonc`, and switch between profiles of concrete models per worktree with `/model-config`. These guides describe the current repository; published packages may differ.

The plugin is published for two hosts:

- OpenCode 2.4.x, from 2.4.3: `@lunchbox-labs/opencode-model-profiles`. Version 1 of this package requires OpenCode 2; 0.3.x is the last release for OpenCode 1.
- Kilo CLI 7.8.x: `@lunchbox-labs/kilo-model-profiles`. Its version 1 behaves as 0.3.3 did.

The pages describe the OpenCode package. [Host differences](Usage#host-differences) lists the config files, directories, variables and built-in agents that differ on Kilo, and what Kilo CLI, whose plugin API is an older one, does differently when it installs the plugin, applies a pick and falls back.

## User documentation

- [Usage](Usage): installation, `modelRef`, `models.jsonc`, the changes in 1.0 on OpenCode and host differences.
- [Profiles](Profiles): picking a profile, where the choice is saved and precedence.
- [Fallbacks](Fallbacks): what happens when the configuration or a model can't be used.

## Developer documentation

- [Developer](Developer): the workspace, development and compatibility testing.
- [Publishing](Publishing): trusted publisher setup and the release workflow.
