# Fallbacks

This page describes the OpenCode package. [Configuration problems](#configuration-problems) and the TUI's toasts apply to Kilo CLI as written; [Fallbacks on Kilo](Usage#fallbacks-on-kilo) covers the rest, since Kilo saves availability between starts, moves prompts off unavailable models and does not check variants.

## Configuration problems

Problems in the configuration never stop OpenCode. A missing or unparsable `models.jsonc`, an invalid entry or a ref that resolves nowhere leaves the affected agents as OpenCode would configure them; invalid entries are skipped one by one, so the rest of the file still applies. An invalid [model setting](Usage#model-settings) is left out on its own, and its ref still applies. An undefined profile is skipped as [Profiles](Profiles#precedence) describes.

## Unavailable models

A ref whose model OpenCode does not offer is left unapplied: the agent keeps the model it would have without the ref, its own `model` or else whatever OpenCode chooses for the session. A ref that names a variant its model does not offer still applies, with the model's default variant.

The plugin checks refs against the models OpenCode lists, and checks again when that list or OpenCode's config changes, so a ref starts to apply when its provider connects and stops when the provider goes away, without a restart. Its first check waits until OpenCode says it has started its plugins, admits a prompt or says its models changed, since OpenCode's own providers register after this plugin; refs apply unchecked until then. A provider OpenCode lists only after that check is reported as not connected until it is listed, and the problem then clears without a change to the ref. While OpenCode lists no models at all, as before any provider has connected, nothing is known to be missing and every ref is applied.

If the plugin cannot follow OpenCode's changes any longer (its event subscription failed three times in a row), it says so as a problem of its own. Refs then stay as they were until `/model-config` is opened, which checks them and starts following changes again.

The plugin applies refs after OpenCode has set up the config's agents. When something still changes the agents after it, usually another plugin that also sets agent models, or when OpenCode refuses to let it move behind that, it reports which agents may not get their refs; opening `/model-config` checks again.

Right after OpenCode starts a project, the first prompt waits up to two seconds for the plugin's first check. That cannot change the model of a prompt sent from the TUI, which stores the session's model before the prompt reaches the plugin. It makes sure the first request reads the checked agents and their ref settings, and that a client that stores no model for the session gets its agent's checked model.

OpenCode 2 chooses each session's model itself, so the plugin does not move a prompt from one model to another. A session that was started on a ref's model keeps that model when `models.jsonc` changes the ref or its provider disconnects, and OpenCode reports the model as unavailable if it is. Only a pick in `/model-config` moves a session, and only the one it is made in; picking the current profile again in a session moves it to the edited ref's model (see [Profiles](Profiles#pick-a-profile)).

## Toasts and logs

The TUI shows a warning toast with the first new problem and how many more there are. A problem is toasted once per launch, and again after it went away and came back. `/model-config` lists every current problem under **Problems**, each with its full text.

The server part also writes each problem to its standard error when the set of problems changes. That is not OpenCode's log file: the lines show in the terminal of a server you run in the foreground with `opencode serve`, and the shared background service discards them. A client without the TUI part, such as `opencode run`, therefore shows no problems; check `/model-config` in the TUI.
