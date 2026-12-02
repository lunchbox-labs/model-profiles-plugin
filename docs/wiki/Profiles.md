# Profiles

This page describes the OpenCode package; [Profiles on Kilo](Usage#profiles-on-kilo) lists what Kilo CLI does differently.

## Pick a profile

Run `/model-config` (**Model config** in the command palette). It lists **Defaults only** and each profile, with the current one marked along with where it came from, then every ref with the model it resolves to and the agents that use it, then any problems. Opening it reads `models.jsonc` again and checks the refs against the models OpenCode offers now.

Select a model ref to inspect its provider, model, agents, source and status. A built-in that sets a model of its own, such as `title` with `small_model`, does not use its `builtins` entry; the ref's row and details say so. The details list every configured parameter, including sampling settings and provider options. Select a row to read its full value in a scrollable view; nested objects and lists are shown as JSON, and credential values are redacted. A problem row opens its full text the same way. Enter returns from a value to the row it came from, and **Back** (left arrow, or the **← Back** row) from a ref to the list. Escape closes the dialog from anywhere.

Picking a profile saves it for the current worktree in OpenCode's state directory and applies it at once: the server part rebuilds OpenCode's agents with the new models, without ending sessions or restarting anything. New sessions and subagents use them from then on. When `defaultProfile` is set and a choice is saved, **Follow defaultProfile** forgets the saved choice.

A session stores the model it runs on, so the plugin also moves the session the pick is made in, and the toast says which of these happened:

- **This session now uses …**: a profile had put the session on its model, and it is switched to the one the picked profile gives its agent. A model counts as a profile's when the agent's ref resolves to it in any profile or in the defaults of `models.jsonc`, or when the plugin gave it to the agent since OpenCode last started the plugin for the project, including before an edit to `models.jsonc`. OpenCode starts it again when its server restarts, when it loads the project again after it unloaded the project for an hour without session activity, and when this plugin's options or the plugins listed before it change.
- **This session stays on …**: the session is on the model the picked profile gives its agent already.
- **This session keeps …, which no profile gives *agent* now**: the session is on a model that does not count as a profile's, such as one picked by hand, so it is left alone. The variant counts too, such as one the TUI remembered for the model. Pick the model in OpenCode's model list to change it.
- **This session was left alone**: you picked a model, or switched to an agent with another model, and have not sent a prompt since. OpenCode applies that choice with your next prompt, so the plugin does not move the session.

The toast says nothing about the session when the picked profile gives its agent no model, because the agent sets its own or the ref's model is unavailable; the session keeps its model then.

Other open sessions keep their models. To move one, open `/model-config` in it and pick the profile again, even the one that is already current. Picked from the home screen, a profile applies to new sessions and subagents only. The plugin cannot see which agent the prompt has selected, so after a switch with Tab to another agent that has the session's model it still moves the session for the agent the session last ran. The TUI keeps the model it showed for that agent when you switched, though, and puts the session back on it with your next prompt. OpenCode's own rules for new sessions still hold: a model picked by hand for an agent wins until the TUI restarts, and a remembered variant wins over the ref's (see [Usage](Usage#name-the-model-an-agent-uses)).

`OPENCODE_MODEL_PROFILE=<profile>` selects a profile for one OpenCode server and overrides the saved choice. The server part reads it, so set it where the server runs: in the terminal for `opencode --standalone`, or with `opencode service set env OPENCODE_MODEL_PROFILE <profile>` and a service restart for the shared background service. `/model-config` shows when it is set; a pick made then is saved and applies once the variable is gone, and moves no session. When the variable is set in the terminal the TUI runs in but the server runs without it, or with another value, the TUI says so in a toast when it starts.

OpenCode and Kilo keep their choices apart, each in its own state directory (see [Host differences](Usage#host-differences)), so a pick in one host never changes the other.

## Precedence

The profile variable, then the saved worktree choice, then `defaultProfile`, then defaults only. A profile that `models.jsonc` does not define is skipped in favour of the next.
