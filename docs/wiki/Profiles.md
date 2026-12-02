# Profiles

This page describes the OpenCode package; [Profiles on Kilo](Usage#profiles-on-kilo) lists what Kilo CLI does differently.

## Pick a profile

Run `/model-config` (**Model config** in the command palette). It lists **Defaults only** and each profile, with the current one marked along with where it came from, then every ref with the model it resolves to and the agents that use it, then any fallbacks. Opening it reads `models.jsonc` again and checks the refs against the models OpenCode offers now.

Select a model ref to inspect its provider, model, agents, source and status. The details list every configured parameter, including sampling settings and provider options. Select a row to read its full value in a scrollable view; nested objects and lists are shown as JSON, and credential values are redacted. A fallback row opens its full text the same way. Enter returns from a value to the row it came from, and **← Back** from a ref to the list. Escape closes the dialog from anywhere.

Picking a profile saves it for the current worktree in OpenCode's state directory and applies it at once: the server part rebuilds OpenCode's agents with the new models, without ending sessions or restarting anything. A session that already has a model keeps it, as OpenCode decides (see [Usage](Usage#name-the-model-an-agent-uses)). When `defaultProfile` is set and a choice is saved, **Follow defaultProfile** forgets the saved choice.

`OPENCODE_MODEL_PROFILE=<profile>` selects a profile for one OpenCode server and overrides the saved choice. The server part reads it, so set it where the server runs: in the terminal for `opencode --standalone`, or with `opencode service set env OPENCODE_MODEL_PROFILE <profile>` and a service restart for the shared background service. `/model-config` shows when it is set; a pick made then is saved and applies once the variable is gone.

OpenCode and Kilo keep their choices apart, each in its own state directory (see [Host differences](Usage#host-differences)), so a pick in one host never changes the other.

## Precedence

The profile variable, then the saved worktree choice, then `defaultProfile`, then defaults only. A profile that `models.jsonc` does not define is skipped in favour of the next.
