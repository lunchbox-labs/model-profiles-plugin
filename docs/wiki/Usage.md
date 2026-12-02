# Usage

Model Profiles resolves each agent's `modelRef` to a model from `models.jsonc`. This page describes the OpenCode package; [Host differences](#host-differences) covers Kilo CLI.

## Install

On OpenCode 2.4.3 or newer in the 2.4 line, add `@lunchbox-labs/opencode-model-profiles` to `plugins` in `opencode.jsonc`. The one entry loads both parts: the server part sets agent models, and the TUI part adds the `/model-config` dialog and toasts for problems.

```jsonc
{ "plugins": ["@lunchbox-labs/opencode-model-profiles"] }
```

Version 1 of the OpenCode package requires OpenCode 2; 0.3.x is the last release for OpenCode 1. `models.jsonc` and the saved profile choices carry over from 0.3, and [Changes in 1.0 on OpenCode](#changes-in-10-on-opencode) lists what behaves differently.

For Kilo CLI, see [Install on Kilo](#install-on-kilo). Each package works only in its own host, and reads only that host's directories and variables.

## Name the model an agent uses

Declare the ref as `modelRef` in the agent's request body. That works in every agent definition OpenCode reads, in `opencode.jsonc` and in Markdown:

```jsonc
{
  "agents": {
    "reviewer": { "request": { "body": { "modelRef": "reasoning" } } },
  },
}
```

```markdown
---
description: Reviews changes
mode: subagent
permissions:
  - action: edit
    resource: "*"
    effect: deny
request:
  body:
    modelRef: reasoning
---
```

A top-level `modelRef` works only in a definition OpenCode reads in its older agent format, where it moves the keys it does not know into the request body itself. Those are an entry under `agent` (not `agents`) in `opencode.jsonc`, and a Markdown agent that uses none of `permissions`, `request`, `system` or `disabled`:

```markdown
---
description: Plans and implements changes
mode: primary
modelRef: reasoning
---
```

Anywhere else OpenCode drops a top-level `modelRef` before the plugin sees it. For a Markdown agent, OpenCode's log names the ignored field; for an entry under `agents` nothing is logged. To check a definition, open `/model-config`: an agent whose ref was read is listed on that ref's row. Built-in agents are easiest to give a ref in [`builtins`](#modelsjsonc).

A resolved ref sets the agent's model and variant, replacing any `model` the agent sets itself. `modelRef` is removed from the request body before OpenCode builds the agent.

The ref's model is the agent's configured model, and OpenCode decides when that is used. New sessions, subagents, titles and compaction that follow their agent's model get it, with two exceptions that are OpenCode's own:

- A model you pick by hand for an agent wins for that agent's new sessions until the TUI restarts.
- A variant you once chose by hand for a model is remembered by the TUI and wins over the ref's variant for that model.

A session stores the model it runs on, so an existing session does not change with its agent; [Profiles](Profiles#pick-a-profile) describes what a pick does to the session it is made in.

## models.jsonc

The plugin reads `models.jsonc` from OpenCode's global config directory (`OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`). To use another file, pass `configFile`: an absolute path, a path that starts with `~/`, or a path resolved against that directory:

```jsonc
{
  "plugins": [
    {
      "package": "@lunchbox-labs/opencode-model-profiles",
      "options": { "configFile": "models/work.jsonc" },
    },
  ],
}
```

```jsonc
{
  "$schema": "https://cdn.jsdelivr.net/npm/@lunchbox-labs/opencode-model-profiles/schema.json",
  "defaults": {
    "reasoning": "openai/gpt-6-astra#high",
    "coding": "openai/gpt-5.6-sol",
    "system": "openai/gpt-5.6-terra",
  },
  "profiles": {
    "anthropic-latest": {
      "reasoning": "anthropic/claude-opus-5-5#high",
      "coding": "anthropic/claude-sonnet-5-5",
    },
  },
  "builtins": { "general": "coding", "title": "system" },
}
```

- `defaults` maps ref names to models. A model is `"provider/model"`, `"provider/model#variant"` as OpenCode writes model references, or an object with `model` and the [model settings](#model-settings) to send with it. An object's `variant` key does the same as `#variant` and wins over it.
- `profiles` maps profile names to refs. A ref the selected profile leaves out comes from `defaults`.
- `builtins` gives refs to OpenCode's built-in agents: `build`, `plan`, `general`, `explore`, `compaction` and `title`. A `modelRef` the built-in's own definition declares, or a `model` it sets itself, wins over `builtins`; `small_model` in `opencode.jsonc` counts as the `title` agent's own model. `/model-config` names, on the ref's row, a built-in whose own `model` wins over its `builtins` entry. Built-ins with neither keep OpenCode's default model choice. An entry for a built-in the project does not have, such as one you disabled, is skipped with a notice.
- `defaultProfile` (optional) names the profile used when none is saved for the worktree.

The file is read again when OpenCode's config or models change (`opencode reload`, an edited config file, a provider that connects), when `/model-config` opens and when you pick a profile. An edit to `models.jsonc` alone therefore applies the next time one of those happens; opening `/model-config` is the quickest.

## Model settings

An object ref carries the settings its model needs:

```jsonc
{
  "defaults": {
    "reasoning": {
      "model": "openai/gpt-6-astra#high",
      "options": { "reasoningSummary": "detailed" },
    },
    "coding": {
      "model": "openai/gpt-6",
      "temperature": 0.2,
      "reasoningEffort": "high",
    },
  },
}
```

- `temperature` and `top_p` are sent as the request's sampling settings.
- `options` are provider options. Any other key is one too, so `"reasoningEffort": "high"` is the same as `"options": { "reasoningEffort": "high" }`. The plugin adds them to the request before OpenCode combines it with the options of the model and its variant, which the plugin does not see, so write a nested option object in full instead of counting on its keys merging with the model's.
- Keys that configure the agent rather than its model, such as `system`, `permissions`, `steps` or `mode`, are left out with a notice. Set those on the agent.

OpenCode 2 has no agent-level model settings, so the plugin adds a ref's settings to each request the agent sends to the ref's model: prompts, compaction and, for the `title` agent's ref, titles. A compaction request gets the settings of the `compaction` agent's ref when it runs on that ref's model, and otherwise those of the session's agent. A request that runs on another model, such as one picked by hand, gets none of them. For settings that should apply however the model is chosen, define a variant on the model in `opencode.jsonc` and name it in the ref.

A variant the model does not offer is left off with a notice, and the agent uses the model's default variant. A ref whose model is unavailable is not applied at all (see [Fallbacks](Fallbacks)). A profile's ref replaces the default's whole entry, settings included, so a profile that sets `"coding": "openai/gpt-6-luna"` drops the settings `defaults.coding` has. An invalid setting is left out with a notice and the rest of the ref still applies.

Fuller examples are in [packages/opencode/examples/models.jsonc](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/packages/opencode/examples/models.jsonc) and, for Kilo, [packages/kilo/examples/models.jsonc](https://github.com/lunchbox-labs/model-profiles-plugin/blob/main/packages/kilo/examples/models.jsonc).

[Profiles](Profiles) covers switching profiles, and [Fallbacks](Fallbacks) what happens when an entry or model can't be used.

## Changes in 1.0 on OpenCode

Version 1 of the OpenCode package is built on OpenCode 2's plugin API, and some behaviour changed with it. The Kilo package's 1.0 behaves as 0.3.3 did.

- One `plugins` entry in `opencode.jsonc` loads both parts, and options are passed as `{ "package", "options" }`.
- Agent definitions from 0.3 keep working as long as OpenCode reads them in its older format. When you convert one to OpenCode 2's fields (an entry under `agents`, or a Markdown agent with `permissions`, `request`, `system` or `disabled`), move `modelRef` into `request.body`, as [above](#name-the-model-an-agent-uses).
- OpenCode 2 names provider options by its own option names for each provider protocol, not by the fields of the HTTP request body. Options a 0.3 `models.jsonc` passed through may no longer have an effect; check them against OpenCode 2's provider documentation.
- A ref's `temperature`, `top_p` and options reach only requests on the ref's own model. OpenCode 2 has no agent-level `temperature`, `top_p` or `options`, so there is nothing for a ref to merge with or to restore on another model.
- `small_model` is the `title` agent's own model in OpenCode 2, so it wins over `builtins.title`. Remove it, or give the `title` agent a `modelRef`, to use the ref.
- `summary` is no longer a built-in to give a ref, since OpenCode 2 does not run that agent; a `builtins.summary` entry is skipped with a notice.
- A pick, an edited `models.jsonc` and a provider that connects apply by rebuilding OpenCode's agents. Nothing is disposed, so running sessions, terminals, MCP and LSP servers are left alone, and a pick never waits for them. The session a pick is made in moves to the new model when it was on the old profile's (see [Profiles](Profiles#pick-a-profile)).
- A ref whose model is unavailable is left unapplied, and the plugin no longer moves a prompt off a model: OpenCode 2 chooses the session's model itself. Availability is no longer saved between starts.
- `OPENCODE_MODEL_PROFILE` is read by the OpenCode server, which with the shared background service is not the terminal you start `opencode` in (see [Profiles](Profiles)).
- In `/model-config`, Escape closes the whole dialog from anywhere. **Back** (left arrow) returns from a ref's details to the list, and Enter from a value.
- Problems are shown by the TUI part, as toasts and in `/model-config`. A client without it, such as `opencode run`, shows none (see [Fallbacks](Fallbacks#toasts-and-logs)).

## Host differences

The two hosts have different plugin APIs. The format of `models.jsonc`, the way a ref resolves through profiles and defaults, and the `/model-config` list are the same on both. The table lists each host's names and directories, and the sections after it everything Kilo does differently from what the other pages say. `<config>`, `<data>`, `<state>` and `<cache>` stand for `$XDG_CONFIG_HOME`, `$XDG_DATA_HOME`, `$XDG_STATE_HOME` and `$XDG_CACHE_HOME`, else `~/.config`, `~/.local/share`, `~/.local/state` and `~/.cache`.

| | OpenCode | Kilo CLI |
| --- | --- | --- |
| Package | `@lunchbox-labs/opencode-model-profiles` | `@lunchbox-labs/kilo-model-profiles` |
| Plugin config | `plugins` in `opencode.jsonc` | `plugin` in `kilo.jsonc` and `tui.jsonc` |
| `models.jsonc` directory | `OPENCODE_CONFIG_DIR`, else `<config>/opencode` | `KILO_CONFIG_DIR`, else `<config>/kilo` |
| Saved choices | `<state>/opencode` | `<state>/kilo`, or `<data>/kilo/state` (see below), with saved availability |
| Availability comes from | the models OpenCode lists | the connected providers, saved per provider setup (`<data>/kilo/auth.json`, the catalog and Kilo organization) |
| models.dev catalog | not read | `KILO_MODELS_PATH`, else Kilo's cached copy of `KILO_MODELS_URL` (default `https://models.dev`) in `<cache>/kilo` |
| Profile variable | `OPENCODE_MODEL_PROFILE`, read by the OpenCode server | `KILO_MODEL_PROFILE`, read by the `kilo` process |
| Model with a variant | `"provider/model#variant"` or a `variant` key | a `variant` key; `#variant` is read as part of the model's name |
| `$schema` | `https://cdn.jsdelivr.net/npm/@lunchbox-labs/opencode-model-profiles/schema.json` | `https://cdn.jsdelivr.net/npm/@lunchbox-labs/kilo-model-profiles/schema.json` |
| Built-in agents in `builtins` | `build`, `plan`, `general`, `explore`, `compaction`, `title` | `code`, `plan`, `debug`, `ask`, `orchestrator`, `general`, `explore`, `scout`, `compaction`, `title`, `summary` |

Also on Kilo:

- `build` is the old name of `code`, and still works in `builtins` and on agent entries. When both are set, `code` wins. Reports, `/model-config` and fallbacks use `code`.
- `scout` is an experimental agent. `builtins.scout` applies only when `KILO_EXPERIMENTAL` or `KILO_EXPERIMENTAL_SCOUT` is `true` or `1`, or when the config defines a `scout` agent; otherwise it is skipped with a notice.
- When `XDG_STATE_HOME` is unset and `<data>/kilo/state` is a writable folder when Kilo starts, Kilo keeps its state there for that process, and so does the plugin. Restart Kilo after creating or removing that folder.
- Line breaks in `HOME` and the XDG variables are dropped, as Kilo drops them. OpenCode uses those values as they are, and so does the OpenCode package.
- Which providers connect also depends on the Kilo organization in use (`KILO_ORG_ID`, the account of a Kilo sign-in, or the `kilo` provider's organization setting), so availability is saved separately for each. The organization id is used only to tell setups apart and is never written to a file.

The two packages never read or move each other's files or variables, so OpenCode and Kilo keep separate saved choices on one machine.

### Install on Kilo

The Kilo package's 1.0 behaves as 0.3.3 did; none of the [changes on OpenCode](#changes-in-10-on-opencode) apply to it. On Kilo CLI 7.8.x, starting at 7.8.27, add `@lunchbox-labs/kilo-model-profiles` to `plugin` in both `kilo.jsonc` (the server plugin resolves models) and Kilo's `tui.jsonc` (the `/model-config` dialog and fallback toasts):

```jsonc
{ "plugin": ["@lunchbox-labs/kilo-model-profiles"] }
```

Pass `configFile` as the second element of a tuple: `["@lunchbox-labs/kilo-model-profiles", { "configFile": "models/work.jsonc" }]`.

### Agents and settings on Kilo

Kilo CLI has an older plugin API and agent format, so the Kilo package works differently in these ways:

- `modelRef` goes at the top level of an agent's Markdown frontmatter or of its entry under `agent` in `kilo.jsonc`, built-in agents included.
- A model is `"provider/model"` with the variant in a separate `variant` key. Kilo reads `#variant` as part of the model's name, so `"openai/gpt-6#high"` names a model no provider offers and its ref falls back as unavailable; the examples on these pages that use `#variant` need the `variant` key on Kilo. A variant is passed to Kilo as written and is not checked against the model.
- A ref takes the model settings of a Kilo agent entry. `variant`, `temperature` and `top_p` replace the agent's own values, and `options` merge over the agent's own `options`, the ref winning where both set a value; as in Kilo, the variant's own options still win over them. Settings the ref leaves out keep the agent's values.
- A request the agent sends to another model, such as a fallback or a model picked by hand, gets the agent's own `temperature` and `top_p` back, or the provider's default where the agent sets none. The ref's `options` still go with it, as an agent's options do in Kilo.
- The keys left out of a ref as agent settings are those of a Kilo agent entry, such as `prompt`, `permission`, `tools`, `steps`, `mode` or `disable`. `system` and `permissions` are not among them on Kilo and are sent as provider options.
- A `builtins` entry applies to a built-in without a `modelRef` or `model` of its own, as on OpenCode. The Kilo package does not read `small_model`, so `builtins.title` sets the `title` agent's model as it did in 0.3.3.
- A `builtins` entry creates the built-in's agent entry when the config has none. A built-in disabled with `disable: true` stays disabled, without a notice; only `scout` is skipped with one, as above.
- `models.jsonc` is read each time Kilo loads a project. Opening `/model-config` reads only its profile names and `defaultProfile` again, so an edit to a ref applies at the next reload or pick.

### Profiles on Kilo

Picking a profile saves it and reloads the project so it applies at once. If a session is busy or a terminal is open (a reload would end it), the choice is saved, marked **saved, applies on reload**, and the project reloads once no session is busy and every terminal is closed, unless another reload applies it first. `KILO_MODEL_PROFILE` is read from the environment of the `kilo` process.

In the dialog, the problems are listed under **Fallbacks**, Escape in a ref's details or in a value goes back one step, as does the **← Back** row (there is no **Back** action on the left arrow), a fallback row toasts its full text, and a ref's row and details do not name built-ins that keep their own model. Sessions are not switched by a pick: the reload applies it.

### Fallbacks on Kilo

A ref whose model no connected provider offers falls back to the model Kilo would use without the ref: the agent's own `model`, a subagent's parent model, else Kilo's default.

The plugin applies refs before Kilo loads providers, so it saves which models were available in Kilo's state directory and leaves unavailable refs out from the next start. It saves them separately for each provider setup (the `provider` config, the providers `auth.json` holds credentials for, which of the environment variables providers connect with are set, as Kilo's cached models.dev catalog lists them, and the Kilo organization in use), so processes started from different environments on one project don't undo each other's. The eight most recently used setups are kept per project.

Until it has checked once, prompts to such a model are moved to the fallback, with the agent's own `temperature` and `top_p` but still the ref's `options` until the reload leaves the ref out, and once no session is busy and no terminal is open the plugin reloads the project, which restarts its MCP and LSP servers. It tries again whenever a session goes idle or a terminal exits or closes, shows a warning toast while an open terminal holds the reload back, and stops after three reloads Kilo refuses.

That covers built-in agents such as `compaction` and `title` that never receive a prompt of their own; in the first process that meets a broken ref they, and commands that name the agent, can still fail until that reload. A prompt that reuses a ref's unavailable model after the ref is fixed falls back too, while a model you set yourself, on an agent without a ref or as the top-level `model`, is left as Kilo would use it, even one a ref used before. If a provider connects after the last check, its refs apply again after the first reload.

The server plugin also toasts a prompt that runs on another model because of a ref, once per process, so clients without the TUI plugin that show Kilo's toasts see it too. It is also logged as a warning, the only trace in `kilo run` (see `--print-logs`). Those prompt and reload notices are all the Kilo server plugin logs; configuration problems are reported by the TUI plugin's toasts and `/model-config`.
