# State machines

This document describes the state Model Profiles keeps across hooks, events, rebuilds and reloads. Update it in the same PR as any change to these states, their triggers or their exits, following the [state machine conventions](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/state-machines.md), and cover each transition you add or change in the tests under `packages/*/tests`. Known bugs belong in issues, not here.

The core holds every machine below. Profile selection is shared. The rest belongs to one of the two adapters, since the plugin APIs keep state in different places: [OpenCode 2 plugin API](#opencode-2-plugin-api), which the OpenCode package runs, and [OpenCode 1 plugin API](#opencode-1-plugin-api), which the Kilo package runs. Each host package's build inlines the shared core and its own adapter into one chunk that both its server and TUI entries import. [Host paths](#host-paths) gives each host's directories and variables.

Files in the state directory survive restarts and are shared with other processes of the same host.

## Profile selection

Whenever an adapter resolves refs, it reads the profile variable (`OPENCODE_MODEL_PROFILE` or `KILO_MODEL_PROFILE`) through `processProfile` and the saved selection through `readSavedSelection` (`loadProfileInputs` in `packages/core/src/apply.ts`), and `selectProfile` in `packages/core/src/resolution.ts` picks the variable, then the saved selection, then `defaultProfile`, else no profile (defaults only). Unknown profiles are skipped with a notice. Each ref then resolves from the selected profile, then the defaults.

The saved selection is `<state>/model-profiles/worktrees/<hash of worktree>.json`, written by `saveSelection` through a temporary file and rename, and removed by `clearSelection` for "Follow defaultProfile", which the dialog offers only when `defaultProfile` is set and a choice is saved. Reading an invalid or unreadable file adds a notice. Who writes it, and when a saved choice takes effect, depends on the API:

- OpenCode 2: the server plugin writes it in its `select` RPC method and applies it in the same call, through the [refresh](#refresh). A write error is returned to the TUI, which toasts it; nothing changes.
- OpenCode 1: the TUI plugin writes it, and the choice stays pending until the next instance load, whichever reload causes it (see [/model-config dialog and pick](#model-config-dialog-and-pick-opencode-1)).

```mermaid
stateDiagram-v2
    [*] --> Absent
    Absent --> Saved: pick a profile or Defaults only
    Saved --> Saved: pick again
    Saved --> Absent: Follow defaultProfile, when defaultProfile is set
    Absent --> Invalid: file corrupted outside the plugin
    Saved --> Invalid: file corrupted outside the plugin
    Invalid --> Saved: pick
    Absent --> Unreadable: permission or read error
    Saved --> Unreadable: permission or read error
    Unreadable --> Saved: pick, when writable
```

## OpenCode 2 plugin API

`packages/core/src/v2` runs in two processes that share no memory: the server plugin in OpenCode's server, once per location, and the TUI plugin in each terminal client. All state below is closure state of one `setup` call, rebuilt when OpenCode sets the plugin up again, and nothing but the saved selection is written to disk. The tests are `packages/opencode/tests/server.test.ts` and `tui.test.ts`.

### Applied refs

`createServerPlugin` in `packages/core/src/v2/server.ts` keeps `inputs` (models.jsonc, the saved selection and the profile variable, as last read), `available` (the models OpenCode last listed, with their variants) and `applied` (the report and each agent's ref settings from the last run of the transform).

- Setup reads `inputs`, registers the session hooks and the RPC contract, starts the event watcher and registers the agent transform last. `applied` starts as "nothing applied" and stays so until OpenCode first builds its agents. `available` is not read during setup: OpenCode's own provider plugins register after it, so a list read there could miss the providers its config defines. It stays unknown until the first check with a trusted list (see [Activation](#activation)).
- OpenCode runs the transform on every rebuild of its agents: its own config and agent-file reloads, and the plugin's `ctx.agent.reload()`. Each run takes `request.body.modelRef` off every agent, resolves the refs from `inputs`, sets `agent.model` for each ref whose model is in `available`, and replaces `applied`. The transform is synchronous and reads no file.
- `available` is unknown before the first check and while OpenCode lists no models, and every ref is then applied. A list error keeps the previous `available` and is logged.
- The transform runs after OpenCode's config, as [Transform placement](#transform-placement) arranges, so it sees an agent's own `model` next to its ref. A declared `modelRef` replaces the agent's own model; a `builtins` entry applies only to a built-in that has neither a `modelRef` nor a model of its own, which includes the title agent's model from `small_model`.
- A ref whose model is not in `available` is not applied and gets a notice. A ref whose variant its model does not offer is applied without the variant, with a notice. A `builtins` entry for an agent the editor does not hold is skipped with a notice, so the plugin never creates an agent.
- If resolving throws, the transform catches it: nothing is applied, a notice says so, and `modelRef` is still taken off where the editor allows. The next rebuild runs the transform afresh. The transform never throws, because OpenCode detaches everything the plugin registered when one does.
- The session hooks read `applied.settings`: a request by an agent on its applied ref's model gets the ref's `temperature`, `top_p` and options; any other request is left alone. A compaction request names the session's agent but runs on the compaction agent's model when that agent has one, so it gets the compaction agent's ref settings when it is on that ref's model, and the session agent's otherwise. A hook that throws internally leaves the request as OpenCode built it.

```mermaid
stateDiagram-v2
    [*] --> NothingApplied: setup
    NothingApplied --> Applied: OpenCode builds its agents
    Applied --> Applied: rebuild, refs resolved again from the current inputs
    Applied --> Failed: resolving throws, notice
    NothingApplied --> Failed: resolving throws, notice
    Failed --> Applied: next rebuild
    Failed --> Failed: next rebuild throws again
    Applied --> [*]: plugin disposed
    Failed --> [*]: plugin disposed
    NothingApplied --> [*]: plugin disposed
```

Availability, which is part of the inputs' signature:

```mermaid
stateDiagram-v2
    [*] --> Unknown: setup, nothing listed yet, every ref applies
    Unknown --> Known: refresh lists models
    Known --> Known: refresh lists models, or a list error keeps the last list
    Known --> Unknown: refresh lists none
    Unknown --> Unknown: list error or still none
```

### Transform placement

OpenCode replays agent transforms in the order they were registered, and registers its own config transform, which adds the agents and models of `opencode.jsonc` and the agent files, after every plugin's `setup`. A transform registered in `setup` therefore runs before those agents exist. `verifyPlacement` in `packages/core/src/v2/server.ts` moves it behind them. Its state is `registration` and `active` (the registration whose passes count), `moves` (when the transform was last moved), `unplaced` and `moveProblem`.

- Each pass of the transform records what it left (`applied.placed`): the agents it saw, the model it set on each agent it gave one, and the built-ins models.jsonc names. `verifyPlacement` lists OpenCode's agents, which also makes OpenCode rebuild them if needed, and compares. An agent that still declares `request.body.modelRef`, a named built-in the pass never saw, and an agent whose model is not the one the pass set (or that is gone) were changed after the pass.
- When something was, `moveLast` registers the transform again, which puts it last, makes the new registration the `active` one, and then disposes the earlier one. A registration that is not `active` does nothing, so the refs are applied exactly once whichever of the two the host still holds, and the check runs again.
- If the host refuses the new registration, the earlier one becomes `active` again, the agents are reloaded so that it applies what it can see, and `moveProblem` adds a notice; the next check tries again. If the host refuses to dispose the earlier registration, that is logged and the registration stays as a step that does nothing.
- Moves are limited to `placementAttempts` (3) per `placementWindow` (10 seconds), so two plugins that both insist on running last cannot keep rebuilding the agents. At the limit the transform stays where it is and `unplaced` adds a notice naming the affected agents. A later check moves it again once the window has passed, and a `plugin.updated` event clears the window at once, since a changed plugin set makes OpenCode register its transforms again.
- A check that finds nothing changed clears `unplaced` and `moveProblem`. A pass that failed inside the editor says nothing about placement, so no move is made for it. If OpenCode cannot list its agents, the check is skipped and logged.
- It runs at the end of every [refresh](#refresh) pass.

```mermaid
stateDiagram-v2
    [*] --> Placed: setup registers the transform
    Placed --> Placed: check finds nothing changed after the pass
    Placed --> Moving: something changed the agents after the pass
    Moving --> Placed: registered again last, earlier registration disposed or left doing nothing
    Moving --> Refused: the host refuses the new registration, earlier one active again, notice
    Refused --> Moving: next check
    Moving --> Unplaced: three moves within the window, notice
    Unplaced --> Moving: window passed, or plugin.updated
    Unplaced --> Placed: nothing changes the agents after the pass any more
    Refused --> Placed: nothing changes the agents after the pass any more
    Placed --> [*]: plugin disposed
    Unplaced --> [*]: plugin disposed
    Refused --> [*]: plugin disposed
```

### Activation

OpenCode activates a location's plugins in order and its own config and provider plugins after every external one, so when `setup` runs neither the config's agents nor its providers exist yet. Two flags record what the plugin knows about that activation. `settled` lets the RPC methods answer; `listTrusted` says OpenCode's model list holds its config's providers. `whenSettled` and `whenChecked` are promises the RPC methods and the `prompt` hook wait on, resolved when `settled` is set and after the first check with a trusted list (`checked`).

- `trustList` sets `listTrusted` and `settled`. It runs on a `plugin.updated` event for this location, on a `model.updated` event for this location, and at the first `prompt` hook (OpenCode admits a prompt only after activation). Each asks for a [refresh](#refresh).
  - `plugin.updated` comes at the end of an activation only when the plugin set it publishes changed (`packages/core/src/plugin.ts`, `State.changes` in `state.ts`, which compares the serialized set and always publishes the first one), so it comes when a location loads, not when `setup` runs again in a loaded location with the same set, as after a change to this plugin's options or an edit to a local plugin listed before it.
  - `model.updated` covers that case. An activation that runs `setup` again also closes and runs again every plugin after it, OpenCode's provider plugins included. Their new registrations make a new provider snapshot, so `provider.updated` and then `model.updated` are published (`packages/core/src/provider.ts`, `packages/core/src/model.ts`); the activation batches the first to its end.
- `settle` runs `activationGrace` (3 s) after setup when nothing set `settled` sooner. It sets `settled` and asks for a refresh, but not `listTrusted`: a slow activation can still be registering providers when it runs out, so a list read then could report a provider as not connected that is only late.
- A refresh pass that starts before `listTrusted` reads `inputs` and verifies [placement](#transform-placement), so the refs are placed behind the config, but keeps the earlier model list (unknown, so every ref applies) and does not set `checked`. The first pass that starts after it lists the models, sets `checked`, remembers what it applied for [the session a pick was made in](#the-session-a-pick-was-made-in) and resolves `whenChecked`.
- [Problems](#problem-announcements) are announced once `settled` is set. Before `listTrusted` none of them can be about availability, which is read only in a trusted pass, so the ones announced then are real: the watcher stopping, placement, a failing transform, and problems in `models.jsonc` or a ref.
- `view` and `select` wait for `whenSettled` before their own pass. After the grace timer they answer from an unchecked list: the refs are placed, and no availability problem is reported until the list is trusted. Until `checked`, a pick moves no session, since the selection may apply a ref whose model OpenCode does not offer.
- The `prompt` session hook changes nothing. Until `checked` it trusts the list (asking for a pass unless one was asked for already) and waits for `whenChecked`, at most `promptWait` (2 s); after that it returns at once. The wait cannot change the model of a prompt from the TUI, which commits the composer's model before the hook runs; it makes the first request read the checked agents and ref settings, and a session that stores no model run on its agent's checked ref. It never throws.
- Disposing the plugin resolves both promises and clears the grace timer.

```mermaid
stateDiagram-v2
    [*] --> Activating: setup
    Activating --> Activating: untrusted pass, placement verified, nothing announced
    Activating --> Settled: grace timer, RPC methods answer
    Settled --> Settled: untrusted pass, placement verified, problems other than availability announced
    Activating --> Trusted: plugin.updated, model.updated or first prompt
    Settled --> Trusted: plugin.updated, model.updated or first prompt
    Trusted --> Checked: first pass after it, models listed, applied models remembered
    Activating --> [*]: plugin disposed, waiters released
    Settled --> [*]: plugin disposed, waiters released
    Trusted --> [*]: plugin disposed, waiters released
    Checked --> [*]: plugin disposed
```

### Refresh

`refresh` runs one check at a time. A pass re-reads `inputs` and `available` and, when their signature differs from the applied one, stores them and awaits `ctx.agent.reload()`, which makes OpenCode run the transform again. Until OpenCode's model list is trusted (see [Activation](#activation)) it keeps the earlier list. It then verifies the [transform's placement](#transform-placement), sets `checked` when the list was trusted before the pass began, and [announces](#problem-announcements) what changed. `refreshing` holds the pass in flight and `refreshRequested` whether another was asked for meanwhile, so passes never overlap and any number of requests during one share a single further pass.

- Triggers: a `model.updated`, `config.updated`, `agent.updated` or `plugin.updated` event for this location, each new event subscription after a failure, the `view` RPC method (the TUI starting or opening `/model-config`), the `select` RPC method after it wrote the selection, a timer `startupCheckDelay` (500 ms) after setup, the grace timer and the first `prompt` hook (see [Activation](#activation)). OpenCode publishes `plugin.updated` when an activation that changed its plugin set has ended, which is when its config has registered, and `model.updated` after every activation that ran its provider plugins again; the startup timer places the refs behind the config for a subscription that opened too late to see either, and the list is then trusted at the first prompt or the next `model.updated`.
- An unchanged signature reloads nothing, so repeated events cost one read and one listing each and no rebuild. The plugin's own reloads and moves publish `agent.updated`, and the pass that follows finds nothing to do.
- A read or reload error is logged, kept as `refreshProblem` and leaves the last inputs applied; the next trigger tries again. A pick saved during such a pass is answered with `notApplied`, so the TUI does not name the old profile as the one in use. A models file that cannot be parsed is not an error here: it is a loaded state with notices.
- The RPC methods await the pass, so `applied` reflects the new inputs and the final placement before they answer.
- Once the plugin is disposed, a pass in flight stops before storing or reloading and no further pass starts; the startup timer is cleared.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Reading: event, resubscription, view, select or startup timer
    Reading --> Reading: requests during the pass, one more pass
    Reading --> Placing: unchanged, nothing reloaded
    Reading --> Reloading: inputs or availability changed
    Reloading --> Placing: agents reloaded, transform ran
    Reading --> Placing: read error, logged, last inputs stay
    Reloading --> Placing: reload error, logged
    Placing --> Idle: placement verified or left with a notice, problems announced
    Placing --> Reading: a request arrived during the pass
    Idle --> [*]: plugin disposed
    Reading --> [*]: plugin disposed
    Reloading --> [*]: plugin disposed
    Placing --> [*]: plugin disposed
```

### Event watcher

`watchChanges` subscribes to OpenCode's `model.updated`, `config.updated`, `agent.updated` and `plugin.updated` events and calls `refresh` for each one that has no location or this plugin's location (directory and workspace): on a shared server the stream carries every open project's events. `plugin.updated` and `model.updated` also trust OpenCode's model list (see [Activation](#activation)), and `plugin.updated` starts a new window of [moves](#transform-placement). It starts before the transform is registered, so that the events OpenCode publishes at the end of activation are not missed. `watchStopped` records that it gave up.

- A stream that throws or ends is logged and, after `watchRetryDelay` (1 s), subscribed to again, followed by a refresh for whatever changed meanwhile. An event that arrives resets the failure count.
- After `watchAttemptLimit` (3) failures in a row the loop exits and sets `watchStopped`, which adds a notice saying that refs may be out of date and that `/model-config` checks them. It is announced like any other problem.
- If the loop itself throws, which nothing in it is expected to do, that is the same exit: `watchStopped` is set and announced.
- The `view` RPC method starts the loop again when `watchStopped` is set, and clears it, so the notice goes away with the next announcement.
- Disposing the plugin aborts the subscription and the retry delay.

```mermaid
stateDiagram-v2
    [*] --> Watching: setup
    Watching --> Watching: event for this location, refresh
    Watching --> Retrying: stream throws or ends
    Retrying --> Watching: delay over, subscribed, refresh
    Retrying --> Retrying: subscription fails again, fewer than three in a row
    Retrying --> Stopped: third failure in a row, notice
    Stopped --> Watching: view RPC, notice cleared
    Watching --> [*]: plugin disposed
    Retrying --> [*]: plugin disposed
    Stopped --> [*]: plugin disposed
```

### Problem announcements

`announce` runs after every transform run, at the end of every refresh pass and when the watcher stops. It does nothing until `settled` is set (see [Activation](#activation)): before, OpenCode is still activating the plugins that add its config's agents and providers, so what the transform showed says little about them. Availability is read only once the model list is trusted, so a problem announced after the grace timer but before that is never about a missing model. `logged` and `told` hold the notice lists last written to the server's standard error and last emitted to the TUI as the RPC event `changed`; both start as the empty list, so a start without problems announces nothing.

- A notice list equal to `logged` is not logged again, and one equal to `told` is not emitted again, so replays of the transform with the same result are silent.
- A failed emit leaves `told` as it was, so the next announcement sends the list again; the failure is logged once for the same list (`untold`). Until then the TUI still gets the problems from the `view` method whenever `/model-config` opens.
- Nothing is announced after the plugin is disposed.

```mermaid
stateDiagram-v2
    [*] --> Told: setup, no problems
    Told --> Told: same problems again
    Told --> Told: problems changed, logged and emitted
    Told --> Untold: problems changed, emit failed, logged
    Untold --> Told: next announcement, emit ok
    Untold --> Untold: next announcement, emit failed
    Told --> [*]: plugin disposed
    Untold --> [*]: plugin disposed
```

### TUI notices

`registerModelConfig` in `packages/core/src/v2/tui.ts` keeps `shownNotices`, the problems the user has been shown. A list of problems reaches the TUI four ways: the `view` read at setup, a `changed` event for this location, the `view` read when `/model-config` opens and the answer to a pick. Each replaces `shownNotices`. The first, second and fourth toast the problems the previous list did not have; the dialog lists them all itself. A problem that goes away and comes back is new again.

- `listen` opens the subscription to `changed` at setup and reads it in a loop of its own (`listening`). An event for another location is ignored: the directory and the workspace both have to match, and an event without a location is for every location.
- The stream ends when OpenCode's server restarts, and can fail. Either way the loop waits `subscribeRetryDelay` (1 s), reads the `view` to toast what the server reported while nothing was listening, and subscribes again. The subscription is OpenCode's global event stream (`packages/client/src/promise/client.ts`), which does not end when OpenCode unloads an idle location, so this loop never loads one again; the `view` call would, since plugin RPC routes resolve their location through OpenCode's location middleware. An event that arrives resets the failure count, and so does a stream that ends after it had been open `subscribeHealthyAfter` (a minute), so restarts spread over a long lifetime never stop the loop.
- After `subscribeAttemptLimit` (3) failures in a row the loop ends. Opening `/model-config` resets the count and starts it again, and until then the dialog still shows the current problems.
- A failed `view` read at setup shows nothing; `/model-config` reports the server as unreachable when asked.
- The `view` read at setup also compares the profile variable in the TUI's own environment with the one the server reports. When the terminal has one the server does not apply, a warning toast says so once and how to set it for the server.
- Disposing the plugin aborts the subscription and the retry delay, and later events toast nothing.

```mermaid
stateDiagram-v2
    [*] --> Subscribed: setup
    [*] --> Retrying: setup, subscribing throws
    Subscribed --> Subscribed: changed event for this location, new problems toasted
    Subscribed --> Retrying: stream ends or fails, counted as a failure
    Subscribed --> Retrying: stream ends after a minute or more, count starts again
    Retrying --> Subscribed: delay over, view read for missed problems, subscribed
    Retrying --> Retrying: subscribing fails again, fewer than three in a row
    Retrying --> Stopped: third failure in a row
    Stopped --> Subscribed: /model-config asked for, subscribing works
    Stopped --> Retrying: /model-config asked for, subscribing throws
    Subscribed --> [*]: plugin disposed
    Retrying --> [*]: plugin disposed
    Stopped --> [*]: plugin disposed
```

### The session a pick was made in

OpenCode stores each session's model and uses it before the agent's, so a rebuilt agent alone does not change a session that already exists. The TUI sends the id of the session on screen with `select` (`ui.router.current()`; none on the home screen), unless the session holds a choice the user has not sent: when the prompt's selected model (`ui.model.current()`) differs from the one the TUI's copy of the session stores, the user picked a model or switched to an agent with another model since the last prompt, and the TUI applies that choice at the next submit. The pick then names no session, and its toast says the session was left alone.

After the refresh, unless the profile variable decides the profile (`report.environmentProfile`), so that the pick changed nothing that is applied, and only once a check with a trusted model list has run (`checked`, see [Activation](#activation)), `followPick` in `packages/core/src/v2/server.ts` reads the session and compares its stored model with what the selection now applies to the session's agent. A stored model is profile-given (`profileGiven`) when this plugin's setup applied it to the agent in a check with a trusted list or a transform run after it (`history`: per agent the last `rememberedModels` (8) models, for at most `rememberedAgents` (256) agents, the agent given a model longest ago forgotten first; a run before that check may have run before the config's agents were added), or when the agent's ref resolves to it in some profile or in the defaults of `models.jsonc` as it is now; a ref's variant the model does not offer counts as no variant, since that is how it was applied. The `default` variant counts as no variant, as it does in OpenCode. The answer's `session` field says what happened, and the TUI's toast repeats it:

- No session id, the profile variable set, no check with a trusted list yet, a session without a stored agent, or an agent the selection applies no model to (it has no ref, it keeps its own model over a `builtins` entry, or its ref's model is unavailable): no `session` field, and nothing is switched.
- The session stores no model: it runs on its agent's, so it is `switched` (or `same`) without a call.
- The stored model is what the selection applies: `same`.
- The stored model is profile-given and the selection applies another: `ctx.session.switchModel`, then `switched`. This holds for the profile that was already current too, so the pick can be repeated in each session that should follow. OpenCode publishes the change, and the TUI's composer takes the session's stored model.
- The stored model is not profile-given: `kept`, with the agent, and the toast says no profile gives that agent the model now. A person or another tool may have put it there, or a profile before this setup's `history` began.
- Reading or switching the session throws: `failed` with the reason. The pick itself stays saved and applied.
- A pick that is `notApplied` moves nothing, and neither does one made after the plugin was disposed.

`history` lives only as long as the plugin's setup. OpenCode runs `setup` again when its server restarts, when it loads the location again after unloading it (`packages/core/src/location-activity.ts`: after 60 minutes without session activity by default, `experimental.location_idle_timeout`, unless an open terminal or client socket retains it), and when the plugins ahead of this one or its options change. After that, a model that neither the current `models.jsonc` nor a later check has given the agent reads as not profile-given. The TUI cannot read which agent the prompt has selected, so a switch with Tab to another agent with the same model goes unnoticed and the session is moved for the agent it last ran; the TUI pinned the model it showed for the new agent when it switched (`packages/tui/src/context/local.tsx`), so the next submit commits that agent and that model, undoing the move.

```mermaid
stateDiagram-v2
    [*] --> Unsent: pick made in a session
    Unsent --> [*]: prompt's model differs from the session's, no session sent, toast says it was left alone
    Unsent --> Comparing: no unsent choice, session id sent
    Comparing --> [*]: profile variable set or no trusted check yet, no answer
    Comparing --> [*]: selection applies no model to the agent, no answer
    Comparing --> [*]: session stores no model, switched or same
    Comparing --> [*]: stored model is the selection's, same
    Comparing --> Switching: stored model is profile-given, selection applies another
    Comparing --> [*]: stored model not profile-given, kept with the agent
    Comparing --> [*]: session cannot be read, failed
    Switching --> [*]: switched
    Switching --> [*]: OpenCode refuses, failed
```

### /model-config flow

One flow runs at a time: `flow` is a revision that each open increments, and every step checks it and `disposed` before acting, so a slower earlier open, or one in progress when the plugin is disposed, opens nothing.

- Open calls the `view` RPC method. If the call throws or its answer cannot be read, a warning toast names the reason and the config key to check, and the flow ends.
- The list, a ref's details and a value are OpenCode dialogs. OpenCode shows one dialog at a time and resolves a select dialog with nothing both when the user presses Escape and when another dialog replaces it. The flow cannot tell these apart, and opening its own dialog again would close the other one, so either ends the whole flow. Going back is explicit: the **Back** action (left arrow) or the **← Back** row from a ref's details, and Enter from a value. The action closes the dialog itself after marking that it went back, since an action leaves a select dialog open.
- A value is shown by the [value view](#value-view). When there is no viewer or it fails to load, the value is toasted and the flow continues at the row it came from.
- A ref's row and details name the built-ins whose `builtins` entry yields to a model of their own (the view's `yielded`). That is information, not a problem: it is neither listed under **Problems** nor toasted.
- A profile, Defaults only or Follow defaultProfile row ends the flow and calls the `select` RPC method. Its answer is toasted: the profile in use, what the pick did to [the session it was made in](#the-session-a-pick-was-made-in), or that it left that session alone for a choice not sent yet, and any new problems; that the choice is saved but not applied yet when the server could not rebuild its agents (`notApplied`), that the choice is saved while the profile variable still applies to this server, or why it could not be saved (the server's error, a call that threw, or an unreadable answer). A failed pick changes nothing; the user picks again.

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Reading: /model-config
    Reading --> Closed: view call fails or cannot be read, warning toast
    Reading --> Closed: a newer flow started, or plugin disposed
    Reading --> List: view read
    List --> RefDetails: ref row
    RefDetails --> List: Back action or Back row
    RefDetails --> Value: detail row with a value
    List --> Value: fallback row
    Value --> RefDetails: Enter, from a detail
    Value --> List: Enter, from a fallback
    Value --> RefDetails: viewer missing or failed, value toasted, from a detail
    Value --> List: viewer missing or failed, value toasted, from a fallback
    List --> Picking: profile, Defaults only or Follow defaultProfile
    Picking --> Closed: saved and applied, "Using" toast that says what the session on screen does
    Picking --> Closed: saved and applied, session not switched, warning toast
    Picking --> Closed: saved, agents not rebuilt, "not applied yet" toast
    Picking --> Closed: saved, profile variable still applies, toast
    Picking --> Closed: not saved, warning toast
    List --> Closed: Escape or replaced by another dialog
    RefDetails --> Closed: Escape or replaced by another dialog
    Value --> Closed: Escape or replaced by another dialog
    List --> Closed: plugin disposed
    RefDetails --> Closed: plugin disposed
    Value --> Closed: plugin disposed
    Picking --> Closed: plugin disposed, no toast
```

### Value view

`createValueViewer` in `packages/core/src/v2/value-view.ts` builds a scrollbox with a delayed focus and a resize listener; the host package loads OpenTUI for it lazily. `shownValue` in the TUI plugin is the view on screen. One keymap layer in the dialog's `modal` mode carries Enter, Page Up, Page Down, Home and End; its commands are enabled only while `shownValue` is set, so in every other dialog those keys stay OpenCode's.

- Showing a value sets `shownValue` and hands the view to `ui.dialog.show`. Closing the dialog, by Enter, Escape or replacement, clears `shownValue`; OpenCode then destroys the view, which removes its listener and timer.
- A loader that throws returns "failed" to the flow, which toasts the value instead.
- Disposing the plugin while a value is shown destroys the view itself. `dispose` is safe to call again and after OpenCode destroyed the view.

```mermaid
stateDiagram-v2
    [*] --> None
    None --> Loading: detail or fallback row chosen
    Loading --> None: load fails, value toasted
    Loading --> None: plugin disposed, view destroyed unseen
    Loading --> Shown: view handed to the dialog
    Shown --> None: Enter, Escape or replaced, OpenCode destroys the view
    Shown --> [*]: plugin disposed, plugin destroys the view
    None --> [*]: plugin disposed
```

### Error containment

- The transform and the session hooks are wrapped whole, so a failure leaves OpenCode's own agents and request settings in place. The `prompt` hook only waits, with a time limit, and cannot fail.
- The RPC methods never throw: `view` always answers with the current view, and `select` answers with `error` set, or with `session.failed` when only the session could not be switched.
- Background work (`refresh`, `announce`, the watcher) reports its own failures to the server's standard error and ends in a rejection handler. If the watcher loop itself throws, it logs and sets `watchStopped`, the same exit as repeated stream failures.
- In the TUI every RPC call is awaited inside a `try`, and the command's handler ends in a rejection handler.

## OpenCode 1 plugin API

`packages/core/src/v1` runs these machines in Kilo CLI. The server plugin's factory runs once per instance load, so closure state is rebuilt on every reload. Module-level state such as `availability`, `refModels`, `reloadedFor`, `toastedFallbacks` and `stateFallbacks` has one copy per process and survives reloads. The tests are `packages/kilo/tests/v1-adapter.test.ts`, `v1-model-details.test.ts` and `kilo-compatibility.test.ts`; the first two run the adapter with the plain host profile in `packages/kilo/tests/plain-host/`, whose variables are named `OPENCODE_*` where this section says `KILO_*`.

### Fallback and reload controller

The server plugin in `packages/core/src/v1/server.ts` keeps `applied`, what its config hook applied (assignments, `handSetModels`, `configuredModel`, `configuredProviders`), and passes a getter for it to `createFallbacks`, which keeps per-instance closure state:

- `checkedOnce`: whether the first-event availability check was scheduled.
- `firstCheckPending`: that check has not settled yet.
- `reloadRequestedDuringFirstCheck`: a reload trigger arrived while the first check was pending and no reload was wanted yet.
- `lastAvailable`: the last provider and model set this instance saw.
- `reloadWanted`: the applied refs no longer match availability.
- `reloading`: a reload attempt is in flight.
- `reloadRequestedWhileReloading`: a reload trigger arrived during the attempt in flight.
- `failedReloads`: disposes the host refused in this instance; at three (`reloadAttemptLimit`) the instance stops asking.
- `sessionModels`: each session's model after the hook, for subagent fallback; entries are removed on `session.deleted`.

The module-level `reloadedFor` map (directory to availability key) records the availability of the last successful reload per directory, so the same availability never triggers a second reload in one process. The module-level `toastedFallbacks` set (directory and message) records the fallback and reload toasts already shown, so each appears once per process. The closure state resets on each instance load; `reloadedFor` and `toastedFallbacks` last until the process exits.

Transitions:

- The config hook sets `applied`, including `providerSetup`, the provider setup key described under Availability cache. `handSetModels` holds each agent's own `model` when no applied ref gave that agent its model. If resolution throws, nothing is applied, `modelRef` is stripped and a notice is published.
- The first event of any type sets `checkedOnce` and `firstCheckPending` and schedules `check()`. Every `chat.message` also runs `check()` through `checkMessage`, so the two can run at the same time.
- `check()` reads `config.providers`, saves availability for `providerSetup` (nothing is saved when the config hook failed and left it unset) and then sets `reloadWanted` when fewer than three disposes were refused, `assignmentsAreStale` reports a mismatch and `reloadedFor` does not already hold the current availability key. A provider error returns early and changes nothing. `check()` never clears `reloadWanted`.
- A reload trigger is `session.idle`, `session.status` with an idle status, `pty.exited` or `pty.deleted`. It calls `scheduleReload`, which does nothing unless `reloadWanted` is set. A trigger that arrives while the first check is pending and `reloadWanted` is unset sets `reloadRequestedDuringFirstCheck`, and the first check calls `scheduleReload` once it settles.
- A trigger during an attempt in flight sets `reloadRequestedWhileReloading`. When the attempt ends, it runs once more only if the attempt stopped before asking the host to dispose, so one idle moment reported as both `session.status` and `session.idle` uses one try.
- `reloadWhenIdle` gives up for this attempt, leaving `reloadWanted` set, if `session.status` or `pty.list` errors, a session is not idle or a terminal is open. An open terminal also shows a warning toast, worded by whether refs became unavailable or available again. Otherwise it disposes the instance; on success it clears `reloadWanted` and records `reloadedFor`. A dispose error counts in `failedReloads` and leaves `reloadWanted` set; the third clears it and shows a warning toast that the change applies once the host restarts, and `check()` no longer sets it in this instance.
- A successful dispose ends this closure. The host builds a new instance, whose config hook reads the saved availability.

```mermaid
stateDiagram-v2
    [*] --> Configured: factory and config hook
    Configured --> Checking: first event or chat.message
    Consistent --> Checking: chat.message
    Checking --> Configured: providers error from Configured, nothing changes
    Checking --> Consistent: providers error from Consistent, nothing changes
    Checking --> Consistent: refs match availability
    Checking --> Consistent: stale, but already reloaded for this availability
    Checking --> ReloadWanted: stale
    Checking --> Reloading: first check stale, a trigger arrived while it ran
    ReloadWanted --> ReloadWanted: chat.message or providers error
    ReloadWanted --> Reloading: idle session or terminal exit or removal, no attempt in flight
    Reloading --> Reloading: stopped at a blocker, a trigger arrived during the attempt
    Reloading --> ReloadWanted: session busy, terminal open (toast), status or pty error
    Reloading --> ReloadWanted: dispose error, fewer than three in this instance
    Reloading --> GaveUp: third dispose error, toast
    GaveUp --> GaveUp: chat.message or trigger, no reload asked
    Reloading --> Disposed: dispose ok, reloadedFor recorded
    Disposed --> [*]: new instance runs the factory
    GaveUp --> [*]: another reload builds a new instance
```

### Availability cache

`packages/core/src/v1/fallback.ts` keeps availability in memory (`availability`, keyed by directory and provider setup) and in `<state>/model-profiles/available/<hash of directory>-<provider setup>.json`, one file for each provider setup a directory was checked with.

The provider setup key comes from `providerSetupKey`, which the config hook runs on each load. It is a short hash of the `provider` config (ids, listed models, `whitelist` and `blacklist`), `enabled_providers` and `disabled_providers`, the provider ids in the host's `<XDG_DATA_HOME or ~/.local/share>/<host>/auth.json`, never the credentials under them, and the names of the set, non-empty environment variables providers connect with. Those names are the `env` lists in the host's cached models.dev catalog (`KILO_MODELS_PATH`, else `<XDG_CACHE_HOME or ~/.cache>/<host>/models.json` for the default source, or `models-<sha1 of the URL>.json` when `KILO_MODELS_URL` names another), plus the variables the host's own provider loaders read (the core's `loaderVariables` and the profile's). The profile's `providerSetup` adds host facts that decide which providers connect, such as Kilo's organization. Without a readable catalog, names that match `credentialLikeVariable` count instead. The profile variable (`KILO_MODEL_PROFILE`) never counts. A missing or unreadable `auth.json` counts as no providers. The key changes when any of these do, including once when the catalog is first cached, and that setup then starts from Unknown.

- `knownAvailableModels` reads memory for the current setup first. When memory is empty, the config hook loads a valid file for that setup into memory and refreshes the file's modification time, else it returns unknown, in which case every ref is applied. On that miss it adds the ref models saved in the directory's other setup files to `refModels`, so a changed setup key doesn't forget them; their models are never read.
- `rememberAvailableModels` runs on every successful check for which the config hook set a provider setup, and always replaces memory. It writes the file through a temporary file and rename when memory was empty, the availability key changed or the ref-model set grew. Before writing it merges the ref models already in the file. After writing it deletes the pre-0.1.3 `<hash of directory>.json`, whose ref models it has merged and whose models it ignores, and prunes the directory's other setup files to the seven most recently written or loaded, so eight remain with the current one. Write, delete and prune errors are ignored. Pruning removes only files; a process that already holds the setup in memory keeps it and writes the file again on its next change.
- Memory always wins within a process. Processes with different setups use different files. Between processes with the same setup the file is last writer wins for models, and a process does not reread a file another process wrote once its memory is filled.

```mermaid
stateDiagram-v2
    [*] --> Unknown: no memory and no valid file for this setup, never checked or pruned
    [*] --> FromFile: config hook loads a valid file for this setup, refreshing its time
    Unknown --> FromFile: a later config hook finds a valid file
    Unknown --> Known: check() succeeds
    FromFile --> Known: check() succeeds
    Known --> Known: check() replaces memory, file rewritten if the key changed or ref models grew
```

The pre-0.1.3 file is a separate, one-way machine: it is read for its ref models and deleted on the first write of any setup for that directory. Version 0.1.3 never writes it; one that an older process writes again is merged and deleted on the next write.

### Ref-model registry

`refModels` in `packages/core/src/v1/fallback.ts` holds every model an applied ref put on an agent. Each successful check adds the models of the current applied assignments, and it is saved with availability. Loading a setup's file adds that file's ref models, a config hook that finds no file for its setup adds those of the directory's other setup files, and the first write after an upgrade adds the pre-0.1.3 file's. In memory it only grows. A write merges the ref models already in the file, so a file only loses them when it is pruned. `checkMessage` reroutes a prompt off a model in this set when the model is unavailable and the host took it from the agent or session, except when the agent has no applied ref and the model is the one it sets by hand (`handSetModels`, else the top-level `model`) and none of its refs names it, which is left as the host would use it.

### Fallback toasts

`reportFallback` in `packages/core/src/v1/server.ts` toasts a message through `client.tui.showToast` and logs it as a warning, once per process for each directory and message, using `toastedFallbacks`. A rejected toast or log call is ignored, so it never fails a prompt or a reload attempt, and the message is not toasted again: the log line still records it if the toast fails, and if both fail, nothing does. This is an exception to retrying a cached failure: `showToast` only posts to the host's event bus, so a resolved call doesn't prove the toast was seen, and a rejection can arrive after the toast was delivered, so retrying risks the duplicate that `toastedFallbacks` exists to prevent. It runs when `checkMessage` moves a prompt to a fallback model, when a prompt runs on another model because its agent's ref was left out as unavailable, and for the reload controller's waiting and give-up notices.

```mermaid
stateDiagram-v2
    [*] --> NotShown
    NotShown --> Shown: prompt moved, ref left out, or reload notice, toast and log
    Shown --> Shown: same directory and message, nothing shown
    Shown --> [*]: process exits
```

### TUI notices and provider poll (OpenCode 1)

`registerModelConfig` in `packages/core/src/v1/tui.ts`:

- `readApplied` chains reads through `reading` so they never overlap. Each successful read replaces `shownNotices` with the current notices and returns the ones the previous successful read did not have; a failed read leaves `shownNotices` as it was. `announceFallbacks` and a pick's reload toast those new notices. Opening `/model-config` also reads, so notices it shows count as shown and are not toasted later. A notice that goes away and comes back is new again.
- The TUI words its unavailable-model notices the same way as the server's, so a notice the server reports after its own reload is not toasted twice.
- `providerTimer` polls `api.state.provider` every 500 ms until the list is non-empty, then announces, or stops after 60 ticks without announcing.
- `announceFallbacks` runs at startup, from the poll, on `server.instance.disposed` for this directory while `reloadsInFlight` is zero (including the server's own fallback reload) and no pick is pending, and on `global.disposed`. With a pick pending, that disposal applies the pick instead, as described under the pending pick.

```mermaid
stateDiagram-v2
    [*] --> Polling: register, announce report notices
    Polling --> Polling: tick with no providers, or a dispose event announces
    Polling --> Watching: providers loaded, announce
    Polling --> Watching: 60 ticks, stop without announcing
    Watching --> Watching: global disposed, or instance disposed with no own reload in flight, announce
    Polling --> [*]: lifecycle dispose
    Watching --> [*]: lifecycle dispose
```

### /model-config dialog and pick (OpenCode 1)

In `packages/core/src/v1/tui.ts`, a notice row toasts its full text and keeps the dialog open. A ref row opens its provider, model, agents, source, status and configured parameters. Selecting a detail opens its full value. Back or Escape returns from the ref to the selected row in the list; dismissing a value returns to its selected detail. Dismissing the main list closes it. `viewRevision` invalidates callbacks from replaced views, pending opens and queued returns when a new view opens or the plugin is disposed. A queued return also checks that the client and project still match and another dialog has not opened. A profile, Defaults only or Follow defaultProfile row closes the dialog and runs `choose`, which writes the saved selection itself:

- `choose` saves or clears the selection, toasting and stopping on an error. With `KILO_MODEL_PROFILE` set it toasts that the variable still applies to this process and stops. Otherwise it calls `reload`, and toasts that the choice applies on the next reload if `reload` throws.
- `reload` clears any pending pick, so the newest pick wins, and asks `reloadBlocker`, which reads `session.status` and then `pty.list`. A status or terminal-list error toasts a warning that the choice applies on the next reload, and stops. A busy session or an open terminal makes the pick pending, with an info toast that says what it waits for. Otherwise `disposeFor` increments `reloadsInFlight`, disposes the instance and decrements it. On a dispose error it toasts a warning that the choice applies on the next reload. After a successful dispose it reads the report again and toasts the profile in use with any new notices, or "Saved" when no report comes back.

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Closed: open without a report, warning toast
    Closed --> Open: open with a report
    Open --> Open: notice row toasts
    Open --> RefDetails: choose ref
    RefDetails --> Open: Back or Escape, retain selected ref
    RefDetails --> LoadingValue: choose detail, lazy-load the host viewer
    LoadingValue --> FullValue: viewer loaded while the view is current
    LoadingValue --> RefDetails: load failed, warning and retry, or Escape
    LoadingValue --> Closed: plugin disposed or context replaced
    FullValue --> RefDetails: dismiss value, retain selected detail
    RefDetails --> Closed: plugin disposed or context changes
    FullValue --> Closed: plugin disposed or context changes
    Open --> Closed: dismissed
    Open --> Saving: profile, Defaults only or Follow defaultProfile
    Saving --> Closed: save error or KILO_MODEL_PROFILE set, toast
    Saving --> BlockerCheck: saved, KILO_MODEL_PROFILE unset
    BlockerCheck --> Closed: status or terminal-list error, toast
    BlockerCheck --> Pending: busy session or open terminal, toast
    BlockerCheck --> Disposing: all sessions idle and no terminal open
    Disposing --> Closed: dispose error, toast
    Disposing --> Closed: ok, "Using" or "Saved" toast
    Pending --> Closed: pending pick applied or replaced
```

The TUI adapter loads its host's OpenTUI runtime for full values. The core's `createValueViewer` in `packages/core/src/v1/value-view.ts` owns a scrollbox, a delayed focus, a resize listener and a focused keymap layer. A value stays scrollable after terminal resizes. Destroying the view or aborting the host lifecycle cancels focus, removes the listener and keymap layer, and destroys its renderables. A failed lazy load returns to the selected detail with a warning and can be retried; closing or replacing its loading view invalidates the result. Selection callbacks check their view revision, client, project and disposal state before acting. A pending initial open also yields to any newer dialog.

### Pending pick

`pendingPick` in `registerModelConfig` holds the label of a pick that a busy session or an open terminal held back. `applyingPendingPick` and `pendingPickRetryRequested` keep its retries from overlapping.

- `session.idle`, `session.status` with an idle status, `pty.exited` and `pty.deleted` call `applyPendingPick`, which does nothing without a pending pick.
- A call while an attempt is in flight sets `pendingPickRetryRequested`, and the attempt runs once more when it ends.
- An attempt first waits `pendingPickDelay` (750 ms), because the server plugin's fallback reload reacts to the same events, and its disposal applies the pick without a second reload. It then stops, keeping the pick pending, if the pick is gone or `reloadBlocker` reports a blocker or an error. Otherwise it takes the pick and runs `disposeFor`, which toasts "Using" on success or a warning on a dispose error; either way the pick is no longer pending, so a rerun after a refused dispose does nothing.
- `server.instance.disposed` for this directory while `reloadsInFlight` is zero takes the pick and toasts the profile in use, since any reload applies the saved selection.
- A new pick replaces the pending one. The pending pick lives only in this TUI process; the saved selection stays on disk and applies at the next instance load either way.

```mermaid
stateDiagram-v2
    [*] --> None
    None --> Waiting: pick held back by a busy session or open terminal
    Waiting --> Waiting: new pick replaces the label
    Waiting --> Delaying: idle session or terminal exit or removal
    Delaying --> Waiting: still blocked or check error after 750 ms
    Delaying --> Delaying: still blocked, a trigger arrived during the attempt, delay again
    Delaying --> None: dispose ok, "Using" toast
    Delaying --> None: dispose error, warning toast
    Delaying --> None: another reload applied it during the wait
    Waiting --> None: another reload disposes this instance, "Using" toast
    None --> [*]: lifecycle dispose
    Waiting --> [*]: lifecycle dispose, the saved selection applies at the next load
```

### Event ordering and error containment (OpenCode 1)

- The server `event` hook is synchronous. The first check and every reload attempt are deferred with `setTimeout(0)`, so they run after the event that triggered them, and each ends in `.catch` or a rejection handler. Attempts never overlap; a trigger during one is folded into at most one rerun.
- The first-event check and a `chat.message` check can overlap; whichever finishes last sets memory and `lastAvailable`, so the order matters only if the two provider lists differ.
- `chat.message` swallows any throw from `check()` and `parentModel()`, so no hook or event can fail the host.

## Host paths

Each host package keeps its own files and reads only its own variables; neither reads, moves or imports the other host's. The catalog rows apply only to the OpenCode 1 adapter, which Kilo runs: the OpenCode 2 adapter reads no catalog and no `auth.json`.

|                                   | OpenCode                                      | Kilo                                                                       |
| --------------------------------- | --------------------------------------------- | -------------------------------------------------------------------------- |
| Adapter                           | `packages/core/src/v2`                        | `packages/core/src/v1`                                                     |
| `<host>` directory name           | `opencode`                                    | `kilo`                                                                     |
| Profile variable                  | `OPENCODE_MODEL_PROFILE`                      | `KILO_MODEL_PROFILE`                                                       |
| Config directory override         | `OPENCODE_CONFIG_DIR`                         | `KILO_CONFIG_DIR`                                                          |
| Catalog file override             | not read                                      | `KILO_MODELS_PATH`                                                         |
| Catalog source                    | not read                                      | `KILO_MODELS_URL`, default `https://models.dev`                            |
| Catalog cache file                | not read                                      | `models.json` for the default source, else `models-<sha1 of the URL>.json` |
| Line breaks in home and XDG paths | kept                                          | dropped                                                                    |
| State directory                   | `<XDG_STATE_HOME or ~/.local/state>/opencode` | as OpenCode's with `kilo`, or the data-directory fallback below            |

`stateDirectory` in `packages/core/src/selection.ts` runs whenever an adapter reads its inputs. On the OpenCode 1 API that is each config hook, each availability check and each fallback lookup, and the TUI reads and writes the saved selection at the `selectionFile` path the last config hook reported. On the OpenCode 2 API it is each refresh. For a profile with `stateInDataDirectory` (Kilo), when `XDG_STATE_HOME` is unset or empty, the plugin uses `<XDG_DATA_HOME or ~/.local/share>/kilo/state` if that folder was a writable directory the first time this process looked at it, and the usual state directory otherwise. Kilo makes that choice once at startup, so the module-level `stateFallbacks` map keeps the plugin's answer for each folder until the process exits: creating or removing the folder later changes nothing until a restart. An explicit `XDG_STATE_HOME` always wins. The plugin never creates that folder, and files written under one directory are not moved when the other is chosen after a restart, so the selection and availability there start from Absent and Unknown.

```mermaid
stateDiagram-v2
    [*] --> XdgState: XDG_STATE_HOME set
    [*] --> DataState: XDG_STATE_HOME unset or empty, <data>/kilo/state writable at the first look
    [*] --> DefaultState: XDG_STATE_HOME unset or empty, no writable <data>/kilo/state at the first look
    DataState --> DataState: folder removed or made read-only, kept until the process exits
    DefaultState --> DefaultState: Kilo creates the folder later, kept until the process exits
    DataState --> [*]: process exits
    DefaultState --> [*]: process exits
```

Kilo's `providerSetup` adds the effective organization to the provider setup key: `KILO_ORG_ID`, else the account of a Kilo OAuth entry in `auth.json`, else the `kilo` provider's `kilocodeOrganizationId` option, else the organization in its `baseURL`. Different organizations therefore use different availability files and start from Unknown. The organization id is hashed into the key and never written into a file. Kilo's own loader variables (`KILO_API_KEY`, `KILO_ORG_ID` and the Apertis and Azure OpenAI endpoint variables) count even when the catalog does not list Kilo's own providers.

Kilo's renamed `build` agent and experimental `scout` agent add no state: on every config hook, an entry or `builtins` ref under `build` applies to `code` unless `code` is set too, and `builtins.scout` is skipped with a notice unless `KILO_EXPERIMENTAL` or `KILO_EXPERIMENTAL_SCOUT` is `true` or `1` or the config defines a `scout` agent.
