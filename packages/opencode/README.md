# OpenCode Model Profiles

Choose agent models by name: give each agent a `modelRef`, map refs to models in one `models.jsonc`, and switch between profiles of concrete models per worktree with `/model-config`.

Requires Node **22.18+** and OpenCode **2.4.3 or newer** in the 2.4 line. Version 1 requires OpenCode 2; 0.3.x is the last release for OpenCode 1. For Kilo CLI, use [@lunchbox-labs/kilo-model-profiles](https://www.npmjs.com/package/@lunchbox-labs/kilo-model-profiles) instead.

## Install

Add the package to `plugins` in `opencode.jsonc`. The one entry loads the server part, which sets agent models, and the TUI part, which adds the `/model-config` dialog and fallback toasts:

```jsonc
{ "plugins": ["@lunchbox-labs/opencode-model-profiles"] }
```

[Changes in 1.0](https://github.com/lunchbox-labs/model-profiles-plugin/wiki/Usage#changes-in-10) lists what differs from 0.3.

## Quick start

Set `modelRef` in an agent's Markdown frontmatter:

```markdown
---
description: Plans and implements changes
mode: primary
modelRef: reasoning
---
```

An agent written with OpenCode 2's own fields (`permissions`, `request`, `system` or `disabled`), or an entry under `agents` in `opencode.jsonc`, declares it as `request.body.modelRef` instead; [Usage](https://github.com/lunchbox-labs/model-profiles-plugin/wiki/Usage#name-the-model-an-agent-uses) shows both.

Map refs to models, and any settings to send with them, in `models.jsonc` in OpenCode's global config directory (`~/.config/opencode` by default), with optional profiles that override them:

```jsonc
{
  "$schema": "https://cdn.jsdelivr.net/npm/@lunchbox-labs/opencode-model-profiles/schema.json",
  "defaults": {
    "reasoning": "openai/gpt-6-astra#high",
    "coding": "openai/gpt-5.6-sol",
  },
  "profiles": {
    "anthropic-latest": {
      "reasoning": "anthropic/claude-opus-5-5#high",
    },
  },
}
```

Run `/model-config` to pick a profile for the current worktree; it applies at once, without a restart. Problems in the configuration never stop OpenCode: affected agents keep the model OpenCode would give them, and the TUI shows a toast saying why. [Fallbacks](https://github.com/lunchbox-labs/model-profiles-plugin/wiki/Fallbacks) covers models OpenCode does not offer.

## Documentation

The [wiki](https://github.com/lunchbox-labs/model-profiles-plugin/wiki) has the full guides:

- [Usage](https://github.com/lunchbox-labs/model-profiles-plugin/wiki/Usage): `modelRef`, every `models.jsonc` field, built-in agents, the `configFile` option and the changes in 1.0.
- [Profiles](https://github.com/lunchbox-labs/model-profiles-plugin/wiki/Profiles): the `/model-config` picker, saved choices and precedence.
- [Fallbacks](https://github.com/lunchbox-labs/model-profiles-plugin/wiki/Fallbacks): invalid entries, unavailable models and the toasts that report them.
- [Developer](https://github.com/lunchbox-labs/model-profiles-plugin/wiki/Developer): development, compatibility testing and publishing.

A fuller example is in [examples/models.jsonc](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/packages/opencode/examples/models.jsonc).
