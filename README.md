# Model Profiles

> [!WARNING]
> Model Profiles is no longer maintained and has no release for OpenCode 2. Version 0.3 stays on npm for OpenCode 1 and Kilo CLI, without further updates.
>
> To choose models without it, set `model` at the top level and on each agent in `opencode.jsonc` or `kilo.jsonc`, including built-in agents such as `title` and `compaction`.

Choose agent models by name: give each agent a `modelRef`, map refs to models in one `models.jsonc`, and switch between profiles of concrete models per worktree with `/model-config`.

| Host            | Package                                                     |
| --------------- | ----------------------------------------------------------- |
| OpenCode 1.19.x | [@lunchbox-labs/opencode-model-profiles](packages/opencode) |
| Kilo CLI 7.8.x  | [@lunchbox-labs/kilo-model-profiles](packages/kilo)         |

Both bundle the shared source in [packages/core](packages/core), which is not published on its own. The [wiki](https://github.com/lunchbox-labs/model-profiles-plugin/wiki) covers installation, usage and development for both hosts.
