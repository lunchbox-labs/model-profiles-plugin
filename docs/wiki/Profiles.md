# Profiles

This page describes the OpenCode package; [Profiles on Kilo](Usage#profiles-on-kilo) lists what Kilo CLI does differently.

## Pick a profile

Run `/model-config` (**Model config** in the command palette). It lists **Defaults only** and each profile, with the current one marked along with where it came from, then every ref with the model it resolves to and the agents that use it, then any problems. Opening it reads `models.jsonc` again and checks the refs against the models OpenCode offers now.

Select a model ref to inspect its provider, model, agents, source and status. The details list every configured parameter, including sampling settings and provider options. Select a row to read its full value in a scrollable view; nested objects and lists are shown as JSON, and credential values are redacted. A problem row opens its full text the same way. Enter returns from a value to the row it came from, and **Back** (left arrow, or the **← Back** row) from a ref to the list. Escape closes the dialog from anywhere.

Picking a profile saves it for the current worktree in OpenCode's state directory and applies it at once: the server part rebuilds OpenCode's agents with the new models, without ending sessions or restarting anything. New sessions and subagents use them from then on. When `defaultProfile` is set and a choice is saved, **Follow defaultProfile** forgets the saved choice.

A session stores the model it runs on, so the plugin also moves the session the pick is made in, and the toast says which of these happened:

- **This session now uses …**: the session was on the model the previous profile gave its agent, and is switched to the new profile's.
- **This session stays on …**: both profiles give its agent the same model.
- **This session keeps …, which you chose**: the session was on another model than the previous profile's, so it was picked by hand and is left alone. A variant the TUI remembered for the model counts as a choice too. Pick the model in OpenCode's model list to change it.
- **This session keeps …**: the previous or the new profile gives its agent no model, for instance because the ref's model is unavailable.

Other open sessions keep their models; make the pick in each one that should follow. A model picked by hand but not yet sent with a prompt still wins in that session's prompt. Picked from the home screen, a profile applies to new sessions and subagents only. OpenCode's own rules for new sessions still hold: a model picked by hand for an agent wins until the TUI restarts, and a remembered variant wins over the ref's (see [Usage](Usage#name-the-model-an-agent-uses)).

`OPENCODE_MODEL_PROFILE=<profile>` selects a profile for one OpenCode server and overrides the saved choice. The server part reads it, so set it where the server runs: in the terminal for `opencode --standalone`, or with `opencode service set env OPENCODE_MODEL_PROFILE <profile>` and a service restart for the shared background service. `/model-config` shows when it is set; a pick made then is saved and applies once the variable is gone. When the variable is set in the terminal the TUI runs in but the server runs without it, or with another value, the TUI says so in a toast when it starts.

OpenCode and Kilo keep their choices apart, each in its own state directory (see [Host differences](Usage#host-differences)), so a pick in one host never changes the other.

## Precedence

The profile variable, then the saved worktree choice, then `defaultProfile`, then defaults only. A profile that `models.jsonc` does not define is skipped in favour of the next.
