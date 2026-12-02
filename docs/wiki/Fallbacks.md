# Fallbacks

This page describes the OpenCode package; [Fallbacks on Kilo](Usage#fallbacks-on-kilo) covers Kilo CLI, which saves availability between starts and moves prompts off unavailable models.

## Configuration problems

Problems in the configuration never stop OpenCode. A missing or unparsable `models.jsonc`, an invalid entry or a ref that resolves nowhere leaves the affected agents as OpenCode would configure them; invalid entries are skipped one by one, so the rest of the file still applies. An invalid [model setting](Usage#model-settings) is left out on its own, and its ref still applies. An undefined profile is skipped as [Profiles](Profiles#precedence) describes.

## Unavailable models

A ref whose model OpenCode does not offer is left unapplied: the agent keeps the model it would have without the ref, its own `model` or else whatever OpenCode chooses for the session. A ref that names a variant its model does not offer still applies, with the model's default variant.

The plugin checks refs against the models OpenCode lists, and checks again when that list or OpenCode's config changes, so a ref starts to apply when its provider connects and stops when the provider goes away, without a restart. While OpenCode lists no models at all, as before any provider has connected, nothing is known to be missing and every ref is applied.

If the plugin cannot follow OpenCode's changes any longer (its event subscription failed three times in a row), it says so as a problem of its own. Refs then stay as they were until `/model-config` is opened, which checks them and starts following changes again.

OpenCode 2 chooses each session's model itself, so the plugin does not move a prompt from one model to another. A session that was started on a ref's model keeps that model when the ref changes or its provider disconnects, and OpenCode reports the model as unavailable if it is.

## Toasts and logs

The TUI shows a warning toast with the first new problem and how many more there are. A problem is toasted once per launch, and again after it went away and came back; `/model-config` lists all current ones. The server part logs each problem as a warning in OpenCode's server log when the set of problems changes, which is the only trace for a client without the TUI part, such as `opencode run`.
