import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { ModelProfilesReport } from "@lunchbox-labs/model-profiles-core";
import {
  type ModelConfigView,
  type ValueView,
  type ValueViewerLoader,
  createServerPlugin,
  createTuiPlugin,
  subscribeAttemptLimit,
} from "@lunchbox-labs/model-profiles-core/v2";
import { host } from "../src/host.ts";
import tuiPlugin from "../src/tui.ts";
import {
  FakeServer,
  FakeTui,
  agent,
  eventually,
  model,
  pause,
  temporaryProject,
} from "./fakes.ts";

const directory = "/work/project";
const fallback =
  'Ref "support" uses local/qwen, but provider "local" is not connected; title falls back to OpenCode\'s model until you fix the ref or pick another profile.';
const undefinedRef =
  'Ref "missing" is not defined in profile "work" or defaults; review keeps OpenCode\'s model.';

function report(extra: Partial<ModelProfilesReport> = {}): ModelProfilesReport {
  return {
    version: 1,
    configFile: "/config/opencode/models.jsonc",
    selectionFile: "/state/opencode/model-profiles/selection.json",
    worktree: directory,
    profiles: ["work", "home"],
    profile: "work",
    profileSource: "defaultProfile",
    refs: [
      {
        ref: "coding",
        model: "anthropic/claude-opus",
        settings: ["top_p", "thinking"],
        parameters: { top_p: 0.9, options: { thinking: { budget: 4 } } },
        source: "profile",
        agents: ["build"],
      },
      {
        ref: "support",
        model: "local/qwen",
        parameters: {},
        source: "defaults",
        agents: ["title"],
      },
    ],
    notices: [],
    ...extra,
  };
}

interface FakeView extends ValueView {
  title: string;
  message: string;
  scrolls: [number, string][];
  disposed: number;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function start(
  t: TestContext,
  given: {
    view?: ModelConfigView | (() => Promise<unknown>);
    viewer?: "missing" | "fails";
    directory?: string | null;
    environment?: NodeJS.ProcessEnv;
    prepare?: (tui: FakeTui) => void;
    subscribeHealthyAfter?: number;
  } = {},
) {
  const tui = new FakeTui(
    given.directory === null ? undefined : (given.directory ?? directory),
  );
  const view = given.view ?? { report: report(), defaultProfile: "work" };
  tui.view = typeof view === "function" ? view : async () => view;
  tui.models = [
    { providerID: "anthropic", id: "claude-opus" },
    { providerID: "openai", id: "gpt-6" },
  ];
  given.prepare?.(tui);
  const views: FakeView[] = [];
  const loadViewer: ValueViewerLoader = async () => {
    if (given.viewer === "fails") {
      throw new Error("no renderer");
    }
    return (title, message) => {
      const shown: FakeView = {
        title,
        message,
        element: { title } as unknown as ValueView["element"],
        scrolls: [],
        disposed: 0,
        scrollBy: (delta, unit) => {
          shown.scrolls.push([delta, unit]);
        },
        dispose: () => {
          shown.disposed += 1;
        },
      };
      views.push(shown);
      return shown;
    };
  };
  const cleanup = await createTuiPlugin(
    host,
    given.viewer === "missing" ? undefined : loadViewer,
    {
      subscribeRetryDelay: 1,
      environment: given.environment ?? {},
      ...(given.subscribeHealthyAfter === undefined
        ? {}
        : { subscribeHealthyAfter: given.subscribeHealthyAfter }),
    },
  ).setup(tui.context());
  let stopped = false;
  const stop = async () => {
    if (!stopped && typeof cleanup === "function") {
      stopped = true;
      await cleanup();
    }
  };
  t.after(stop);
  // The plugin reads the view once as it starts, to toast what is already wrong.
  await tick();
  const dialog = async (count: number) => {
    await eventually(
      () => tui.selects.length >= count,
      `select dialog ${count} did not open`,
    );
    await tick();
    assert.equal(tui.selects.length, count);
    return tui.selects[count - 1];
  };
  const value = async (count: number) => {
    await eventually(
      () => views.length >= count && tui.shown !== undefined,
      `value ${count} was not shown`,
    );
    return views[count - 1];
  };
  const toast = async (count: number) => {
    await eventually(
      () => tui.toasts.length >= count,
      `toast ${count} was not shown`,
    );
    await tick();
    assert.equal(tui.toasts.length, count);
    return tui.toasts[count - 1];
  };
  return { tui, views, dialog, value, toast, stop };
}

test("the package's TUI export is a plugin definition that registers /model-config", async (t) => {
  assert.equal(tuiPlugin.id, "model-profiles");
  const { tui } = await start(t);
  const commands = tui.layers.flatMap((layer) => layer.commands);
  assert.deepEqual(
    commands.find((command) => command.id === "model-profiles.config")?.slash,
    { name: "model-config" },
  );
});

test("problems the server already has are toasted once when the TUI starts, and none means no toast", async (t) => {
  const quiet = await start(t);
  assert.deepEqual(quiet.tui.toasts, []);
  assert.deepEqual(quiet.tui.calls, [
    { method: "view", input: {}, options: { location: { directory } } },
  ]);

  const { tui } = await start(t, {
    view: { report: report({ notices: [fallback, undefinedRef] }) },
  });
  assert.deepEqual(tui.toasts, [
    {
      variant: "warning",
      title: "Model Profiles",
      message: `${fallback}\n1 more problem; see /model-config.`,
      duration: 10_000,
    },
  ]);
});

test("a problem is toasted when the server reports it, and again only after it went away", async (t) => {
  const { tui } = await start(t);
  await tui.emit("changed", { notices: [fallback] }, directory);
  assert.equal(tui.toasts.length, 1);
  assert.equal(tui.toasts[0].message, fallback);
  // The same problem with a new one beside it toasts only the new one.
  await tui.emit("changed", { notices: [fallback, undefinedRef] }, directory);
  assert.equal(tui.toasts.length, 2);
  assert.equal(tui.toasts[1].message, undefinedRef);
  await tui.emit("changed", { notices: [fallback, undefinedRef] }, directory);
  assert.equal(tui.toasts.length, 2);

  await tui.emit("changed", { notices: [] }, directory);
  await tui.emit("changed", { notices: [fallback] }, directory);
  assert.equal(tui.toasts.length, 3);

  // Another project's server plugin instance reports to its own TUI.
  await tui.emit("changed", { notices: ["elsewhere"] }, "/work/other");
  // An unreadable report carries no problems.
  await tui.emit("changed", "broken", directory);
  assert.equal(tui.toasts.length, 3);
});

test("a TUI without a location asks the server without one and takes every report", async (t) => {
  const { tui } = await start(t, { directory: null });
  assert.deepEqual(tui.calls, [{ method: "view", input: {}, options: {} }]);
  await tui.emit("changed", { notices: [fallback] }, "/anywhere");
  assert.equal(tui.toasts.length, 1);
});

test("the TUI still starts when it cannot subscribe or read the view, and /model-config says why it has nothing", async (t) => {
  const { tui, toast } = await start(t, {
    view: async () => {
      throw new Error("plugin model-profiles has no method view");
    },
    prepare: (prepared) => {
      prepared.subscribeFailure = "no event stream";
    },
  });
  assert.deepEqual(tui.toasts, []);
  assert.equal(tui.press("model-profiles.config"), true);
  assert.deepEqual(await toast(1), {
    variant: "warning",
    title: "Model Profiles",
    message:
      "Could not read model refs from the server plugin (plugin model-profiles has no method view). Check that @lunchbox-labs/opencode-model-profiles is in plugins in opencode.jsonc.",
    duration: 10_000,
  });
  assert.deepEqual(tui.selects, []);

  // The subscription is tried again each time the dialog is asked for, until it works.
  assert.equal(tui.listenerCount("changed"), 0);
  tui.subscribeFailure = undefined;
  tui.press("model-profiles.config");
  await toast(2);
  assert.equal(tui.listenerCount("changed"), 1);
  tui.press("model-profiles.config");
  await toast(3);
  assert.equal(tui.listenerCount("changed"), 1);
  await tui.emit("changed", { notices: [fallback] }, directory);
  assert.equal(tui.toasts.length, 4);
});

test("an answer the TUI cannot read is reported like a server it cannot reach", async (t) => {
  const { tui, toast } = await start(t, {
    view: async () => ({ report: { version: 2 } }),
  });
  tui.press("model-profiles.config");
  assert.match(
    (await toast(1)).message,
    /^Could not read model refs from the server plugin \(its answer could not be read\)\./,
  );
});

test("/model-config lists the profiles, refs and problems, and picking a profile saves it on the server", async (t) => {
  const { tui, dialog, toast } = await start(t, {
    view: {
      report: report({ notices: [fallback] }),
      saved: { profile: "home" },
      defaultProfile: "work",
    },
  });
  // The start-up toast for the fallback.
  assert.equal(tui.toasts.length, 1);
  tui.select = async () => ({
    view: { report: report({ profile: "home", profileSource: "saved" }) },
  });
  tui.press("model-profiles.config");
  const list = await dialog(1);
  assert.equal(list.title, "Model config");
  assert.equal(list.current, "profile:work");
  assert.deepEqual(
    list.options.map((option) => option.value),
    [
      "follow-default-profile",
      "defaults",
      "profile:work",
      "profile:home",
      "ref:coding",
      "ref:support",
      "notice:0",
    ],
  );
  assert.deepEqual(tui.sizes, ["large"]);

  list.choose("profile:home");
  assert.deepEqual(await toast(2), {
    variant: "success",
    title: "Model Profiles",
    message: "Using home for new sessions and subagents.",
    duration: 5_000,
  });
  assert.deepEqual(tui.calls.at(-1), {
    method: "select",
    input: { profile: "home" },
    options: { location: { directory } },
  });
  // The pick ends the flow: no dialog is opened after it.
  assert.equal(tui.dialogOpen, false);
  assert.equal(tui.selects.length, 1);
});

test("following defaultProfile and defaults only are picks too, and new problems come with the answer", async (t) => {
  const { tui, dialog, toast } = await start(t, {
    view: {
      report: report(),
      saved: { profile: "home" },
      defaultProfile: "work",
    },
  });
  tui.select = async () => ({
    view: { report: report({ notices: [fallback, undefinedRef] }) },
  });
  tui.press("model-profiles.config");
  (await dialog(1)).choose("follow-default-profile");
  assert.deepEqual(await toast(1), {
    variant: "warning",
    title: "Model Profiles",
    message: `Using work for new sessions and subagents.\n${fallback}\n1 more problem; see /model-config.`,
    duration: 10_000,
  });
  assert.deepEqual(tui.calls.at(-1)?.input, { followDefaultProfile: true });
  // The problems came with the pick, so the server's report of them is not toasted again.
  await tui.emit("changed", { notices: [fallback, undefinedRef] }, directory);
  assert.equal(tui.toasts.length, 1);

  tui.select = async () => ({
    view: { report: report({ profile: null, profileSource: "saved" }) },
  });
  tui.press("model-profiles.config");
  (await dialog(2)).choose("defaults");
  assert.equal(
    (await toast(2)).message,
    "Using Defaults only for new sessions and subagents.",
  );
  assert.deepEqual(tui.calls.at(-1)?.input, { profile: null });
});

test("a pick the server's environment overrides is saved, and the toast says what still applies", async (t) => {
  const overridden = report({
    profile: "work",
    profileSource: "environment",
    environmentProfile: "work",
  });
  const { tui, dialog, toast } = await start(t, {
    view: { report: overridden },
  });
  tui.select = async () => ({ view: { report: overridden } });
  tui.press("model-profiles.config");
  (await dialog(1)).choose("profile:home");
  assert.deepEqual(await toast(1), {
    variant: "info",
    title: "Model Profiles",
    message:
      "Saved home for this worktree. OPENCODE_MODEL_PROFILE=work still applies to this OpenCode server.",
    duration: 5_000,
  });
});

test("a pick that fails is reported with the reason, whichever way it fails", async (t) => {
  const { tui, dialog, toast } = await start(t, {
    view: {
      report: report(),
      saved: { profile: "home" },
      defaultProfile: "work",
    },
  });
  const failures: [() => Promise<unknown>, string, string][] = [
    [
      async () => ({ view: { report: report() }, error: "EACCES: read-only" }),
      "profile:home",
      "Could not save home: EACCES: read-only",
    ],
    [
      async () => {
        throw new Error("server went away");
      },
      "defaults",
      "Could not save Defaults only: server went away",
    ],
    [
      async () => ({ ok: true }),
      "follow-default-profile",
      "Could not save defaultProfile (work): the server plugin's answer could not be read",
    ],
  ];
  for (const [index, [select, value, message]] of failures.entries()) {
    tui.select = select;
    tui.press("model-profiles.config");
    (await dialog(index + 1)).choose(value);
    assert.deepEqual(await toast(index + 1), {
      variant: "warning",
      title: "Model Profiles",
      message,
      duration: 10_000,
    });
  }
});

test("a ref's details open from the list, and Back returns to it", async (t) => {
  const { tui, dialog } = await start(t);
  tui.press("model-profiles.config");
  (await dialog(1)).choose("ref:coding");
  const details = await dialog(2);
  assert.equal(details.title, "Model ref: coding");
  assert.deepEqual(
    details.options.map((option) => [option.title, option.description]),
    [
      ["Provider", "anthropic"],
      ["Model", "claude-opus"],
      ["Agents", "build"],
      ["Source", "profile"],
      ["Status", "Available"],
      ["top_p", "0.9"],
      ["options.thinking", '{"budget":4}'],
      ["← Back", undefined],
    ],
  );
  details.choose("back");
  const list = await dialog(3);
  assert.equal(list.title, "Model config");
  // The list comes back on the row that was opened.
  assert.equal(list.current, "ref:coding");

  // A ref whose model the TUI's own list does not have is shown as a fallback.
  list.choose("ref:support");
  const unavailable = await dialog(4);
  assert.deepEqual(
    unavailable.options.find((option) => option.title === "Status")
      ?.description,
    "Fallback to OpenCode's model",
  );
});

test("a value opens in a scrollable view; Enter goes back to the details and Escape closes the whole dialog", async (t) => {
  const { tui, dialog, value, views } = await start(t);
  // Outside a value view the keys are not the plugin's, so OpenCode's dialogs keep them.
  for (const key of ["return", "pageup", "pagedown", "home", "end"]) {
    assert.equal(tui.press(key), false);
  }
  tui.press("model-profiles.config");
  (await dialog(1)).choose("ref:coding");
  const details = await dialog(2);
  assert.equal(tui.press("return"), false);

  details.choose("parameter:1");
  const shown = await value(1);
  assert.equal(shown.title, "options.thinking");
  assert.equal(shown.message, '{\n  "budget": 4\n}');
  assert.equal(tui.shown, shown.element);
  for (const key of ["pageup", "pagedown", "home", "end"]) {
    assert.equal(tui.press(key), true);
  }
  assert.deepEqual(shown.scrolls, [
    [-0.5, "viewport"],
    [0.5, "viewport"],
    [-1, "content"],
    [1, "content"],
  ]);

  assert.equal(tui.press("return"), true);
  const again = await dialog(3);
  assert.equal(again.title, "Model ref: coding");
  assert.equal(again.current, "parameter:1");
  assert.equal(tui.press("return"), false);

  // A plain field is shown as it is written.
  again.choose("field:0");
  const field = await value(2);
  assert.equal(field.title, "Provider");
  assert.equal(field.message, "anthropic");
  tui.escape();
  await tick();
  assert.equal(tui.dialogOpen, false);
  assert.equal(tui.selects.length, 3);
  assert.equal(tui.press("return"), false);
  // OpenCode destroys a view it has taken off the screen; the plugin does not destroy it a second time.
  assert.deepEqual(
    views.map((view) => view.disposed),
    [0, 0],
  );
});

test("a problem's full text opens from the list, and Enter returns to the list", async (t) => {
  const { tui, dialog, value } = await start(t, {
    view: { report: report({ notices: [fallback, undefinedRef] }) },
  });
  tui.press("model-profiles.config");
  (await dialog(1)).choose("notice:1");
  const shown = await value(1);
  assert.equal(shown.title, "Problem");
  assert.equal(shown.message, undefinedRef);
  tui.press("return");
  const list = await dialog(2);
  assert.equal(list.title, "Model config");
  assert.equal(list.current, "notice:1");
});

test("Escape in a list ends the flow, and so does another dialog taking its place", async (t) => {
  const { tui, dialog } = await start(t);
  tui.press("model-profiles.config");
  await dialog(1);
  tui.escape();
  await tick();
  assert.equal(tui.dialogOpen, false);
  assert.equal(tui.selects.length, 1);

  tui.press("model-profiles.config");
  (await dialog(2)).choose("ref:coding");
  await dialog(3);
  // Another plugin or OpenCode itself opens a dialog over the details.
  let otherClosed = false;
  tui.context().ui.dialog.show(
    () => ({}) as never,
    () => {
      otherClosed = true;
    },
  );
  await tick();
  // Going back to the list now would close that dialog.
  assert.equal(otherClosed, false);
  assert.equal(tui.dialogOpen, true);
  assert.equal(tui.selects.length, 3);
});

test("opening /model-config again replaces the dialog that is open instead of stacking a second flow", async (t) => {
  let resolveView: ((view: ModelConfigView) => void) | undefined;
  let calls = 0;
  const { tui, dialog } = await start(t, {
    view: async () => {
      calls += 1;
      // The first call is the start-up read; the second belongs to the first /model-config.
      if (calls === 2) {
        return new Promise<ModelConfigView>((resolve) => {
          resolveView = resolve;
        });
      }
      return { report: report() };
    },
  });
  tui.press("model-profiles.config");
  await eventually(
    () => resolveView !== undefined,
    "the view was not asked for",
  );
  tui.press("model-profiles.config");
  await dialog(1);
  // The slower first answer arrives after the second flow opened its list, and opens nothing.
  resolveView!({ report: report({ profiles: ["late"] }) });
  await tick();
  assert.equal(tui.selects.length, 1);
  assert.deepEqual(
    tui.selects[0].options.map((option) => option.value).slice(0, 3),
    ["defaults", "profile:work", "profile:home"],
  );
});

test("without a value viewer, or when it cannot load, a value is toasted and the flow goes on", async (t) => {
  for (const viewer of ["missing", "fails"] as const) {
    const { tui, dialog, toast } = await start(t, { viewer });
    assert.equal(
      tui.layers.some((layer) => layer.mode === "modal"),
      viewer === "fails",
    );
    tui.press("model-profiles.config");
    (await dialog(1)).choose("ref:coding");
    (await dialog(2)).choose("parameter:1");
    assert.deepEqual(await toast(1), {
      variant: "info",
      title: "Model Profiles",
      message: 'options.thinking\n{\n  "budget": 4\n}',
      duration: 5_000,
    });
    const details = await dialog(3);
    assert.equal(details.title, "Model ref: coding");
    assert.equal(tui.press("return"), false);
  }
});

test("the dialog lists every problem, so the ones it showed are not toasted afterwards", async (t) => {
  let notices: string[] = [];
  const { tui, dialog } = await start(t, {
    view: async () => ({ report: report({ notices }) }),
  });
  notices = [fallback];
  tui.press("model-profiles.config");
  await dialog(1);
  await tui.emit("changed", { notices: [fallback] }, directory);
  assert.deepEqual(tui.toasts, []);
});

test("after the plugin is disposed it drops its subscription, its value view and any flow in progress", async (t) => {
  const { tui, dialog, value, stop } = await start(t);
  assert.equal(tui.listenerCount("changed"), 1);
  tui.press("model-profiles.config");
  (await dialog(1)).choose("ref:coding");
  (await dialog(2)).choose("field:0");
  const shown = await value(1);
  await stop();
  assert.equal(shown.disposed, 1);
  assert.equal(tui.listenerCount("changed"), 0);
  assert.equal(tui.press("return"), false);
  // OpenCode closes the dialog as it turns the plugin off; the flow does not open another.
  tui.escape();
  await tick();
  assert.equal(tui.selects.length, 2);
  await tui.emit("changed", { notices: [fallback] }, directory);
  assert.deepEqual(tui.toasts, []);
});

test("a plugin disposed while a pick is being saved or a value is loading shows nothing afterwards", async (t) => {
  let answer: ((result: unknown) => void) | undefined;
  const picking = await start(t);
  picking.tui.select = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  picking.tui.press("model-profiles.config");
  (await picking.dialog(1)).choose("profile:home");
  await eventually(() => answer !== undefined, "the pick was not sent");
  await picking.stop();
  answer!({ view: { report: report({ profile: "home" }) } });
  await tick();
  assert.deepEqual(picking.tui.toasts, []);

  // The view arrives after the plugin is gone: it is destroyed without being shown.
  let load: (() => void) | undefined;
  const tui = new FakeTui(directory);
  tui.view = async () => ({ report: report() });
  const disposed: string[] = [];
  const cleanup = await createTuiPlugin(host, async () => {
    await new Promise<void>((resolve) => {
      load = resolve;
    });
    return (title) => ({
      element: {} as unknown as ValueView["element"],
      scrollBy: () => undefined,
      dispose: () => {
        disposed.push(title);
      },
    });
  }).setup(tui.context());
  await tick();
  tui.press("model-profiles.config");
  await eventually(() => tui.selects.length === 1, "the list did not open");
  tui.selects[0].choose("ref:coding");
  await eventually(() => tui.selects.length === 2, "the details did not open");
  tui.selects[1].choose("field:0");
  await eventually(() => load !== undefined, "the viewer was not asked for");
  if (typeof cleanup === "function") {
    await cleanup();
  }
  load!();
  await tick();
  assert.deepEqual(disposed, ["Provider"]);
  assert.equal(tui.shown, undefined);
  assert.equal(tui.selects.length, 2);
  assert.deepEqual(tui.toasts, []);
});

test("a subscription that ends is opened again, and problems reported meanwhile are toasted", async (t) => {
  let current: ModelConfigView = { report: report() };
  const { tui, toast } = await start(t, { view: async () => current });
  assert.equal(tui.subscriptions, 1);
  // OpenCode's server restarts: the stream ends without an error.
  current = { report: report({ notices: [fallback] }) };
  await tui.endStreams("changed");
  await eventually(() => tui.subscriptions === 2, "not subscribed again");
  assert.equal((await toast(1)).message, fallback);
  await tui.emit("changed", { notices: [fallback, undefinedRef] }, directory);
  assert.equal(tui.toasts.length, 2);

  // A stream that fails is retried the same way.
  await tui.failStreams("changed", "connection reset");
  await eventually(() => tui.subscriptions === 3, "not subscribed again");
  assert.equal(tui.listenerCount("changed"), 1);
});

test("after three failed subscriptions in a row the TUI stops trying until /model-config opens", async (t) => {
  const { tui, dialog } = await start(t);
  tui.subscribeFailure = "no event stream";
  await tui.endStreams("changed");
  await pause();
  assert.equal(tui.listenerCount("changed"), 0);
  // The first stream ended and two subscriptions failed.
  assert.equal(tui.subscriptions, 1);
  tui.subscribeFailure = undefined;
  await pause();
  assert.equal(tui.subscriptions, 1);

  tui.press("model-profiles.config");
  await dialog(1);
  assert.equal(tui.subscriptions, 2);
  assert.equal(tui.listenerCount("changed"), 1);
  await tui.emit("changed", { notices: [fallback] }, directory);
  assert.equal(tui.toasts.length, 1);
  assert.equal(subscribeAttemptLimit, 3);
});

test("a subscription that stayed open a while starts the count of failures again", async (t) => {
  const { tui } = await start(t, { subscribeHealthyAfter: 30 });
  // The server restarts now and then over a long lifetime; each stream had been open for a while.
  for (let ended = 1; ended <= subscribeAttemptLimit + 1; ended += 1) {
    await pause(40);
    await tui.endStreams("changed");
    await eventually(
      () => tui.subscriptions === ended + 1,
      `not subscribed again after stream ${ended} ended`,
    );
  }
  assert.equal(tui.listenerCount("changed"), 1);
  // Streams that end at once still count, and stop the TUI as before.
  for (let ended = 0; ended < subscribeAttemptLimit; ended += 1) {
    await tui.endStreams("changed");
    await pause(5);
  }
  await pause();
  assert.equal(tui.listenerCount("changed"), 0);
});

test("a report for another workspace in the same directory is not this TUI's", async (t) => {
  const { tui } = await start(t, {
    prepare: (prepared) => {
      prepared.location = { directory, workspaceID: "wrk_one" };
    },
  });
  assert.deepEqual(tui.calls[0].options, {
    location: { directory, workspaceID: "wrk_one" },
  });
  await tui.emit("changed", { notices: [fallback] }, directory, "wrk_two");
  await tui.emit("changed", { notices: [fallback] }, directory);
  assert.deepEqual(tui.toasts, []);
  await tui.emit("changed", { notices: [fallback] }, directory, "wrk_one");
  assert.equal(tui.toasts.length, 1);
  // A report without a location is for every location.
  await tui.emit("changed", { notices: [undefinedRef] });
  assert.equal(tui.toasts.length, 2);
});

test("a profile variable set in the terminal but not for the server is pointed out once", async (t) => {
  const { tui } = await start(t, {
    environment: { OPENCODE_MODEL_PROFILE: " home " },
  });
  assert.deepEqual(tui.toasts, [
    {
      variant: "warning",
      title: "Model Profiles",
      message:
        "OPENCODE_MODEL_PROFILE=home is set in this terminal, but the OpenCode server runs without it, so it does not apply. Set it for the server with `opencode service set env OPENCODE_MODEL_PROFILE <profile>` and restart the service, or start OpenCode with --standalone.",
      duration: 10_000,
    },
  ]);
  // Opening the dialog reads the view again without saying it again.
  tui.press("model-profiles.config");
  await eventually(() => tui.selects.length === 1, "no dialog");
  assert.equal(tui.toasts.length, 1);
});

test("a profile variable the server has too, or a different one, is reported as the server has it", async (t) => {
  const overridden = report({
    profile: "work",
    profileSource: "environment",
    environmentProfile: "work",
  });
  const same = await start(t, {
    view: { report: overridden },
    environment: { OPENCODE_MODEL_PROFILE: "work" },
  });
  assert.deepEqual(same.tui.toasts, []);
  const different = await start(t, {
    view: { report: overridden },
    environment: { OPENCODE_MODEL_PROFILE: "home" },
  });
  assert.match(
    different.tui.toasts[0].message,
    /^OPENCODE_MODEL_PROFILE=home is set in this terminal, but the OpenCode server runs with OPENCODE_MODEL_PROFILE=work, so it does not apply\./,
  );
  // Without the variable in the terminal there is nothing to compare.
  const unset = await start(t, { view: { report: overridden } });
  assert.deepEqual(unset.tui.toasts, []);
});

test("a ref's details have a Back action on the left arrow; the first list has none", async (t) => {
  const { tui, dialog } = await start(t);
  tui.press("model-profiles.config");
  const list = await dialog(1);
  assert.equal(list.actions, undefined);
  list.choose("ref:coding");
  const details = await dialog(2);
  assert.deepEqual(
    details.actions?.map((action) => [action.bind, action.title]),
    [["left", "Back"]],
  );
  details.actions.at(0)?.onTrigger();
  const back = await dialog(3);
  assert.equal(back.title, "Model config");
  assert.equal(back.current, "ref:coding");
  // Escape still closes the whole dialog from the details.
  back.choose("ref:coding");
  await dialog(4);
  tui.escape();
  await tick();
  assert.equal(tui.dialogOpen, false);
  assert.equal(tui.selects.length, 4);
});

test("a pick the server saved but could not apply says so instead of naming the old profile", async (t) => {
  const { tui, dialog, toast } = await start(t);
  tui.select = async () => ({
    view: { report: report(), saved: { profile: "home" } },
    notApplied: "agents are busy",
  });
  tui.press("model-profiles.config");
  (await dialog(1)).choose("profile:home");
  assert.deepEqual(await toast(1), {
    variant: "warning",
    title: "Model Profiles",
    message:
      "Saved home, but it is not applied yet (agents are busy). Opening /model-config tries again.",
    duration: 10_000,
  });
});

test("the list says Problems, and what a saved pick that is not the current one waits for", async (t) => {
  const { tui, dialog } = await start(t, {
    view: {
      report: report({ notices: [fallback] }),
      saved: { profile: "home" },
    },
  });
  tui.press("model-profiles.config");
  const list = (await dialog(1)) as unknown as {
    options: { value: string; category?: string; footer?: string }[];
  };
  const row = (value: string) =>
    list.options.find((option) => option.value === value);
  assert.equal(row("notice:0")?.category, "Problems");
  assert.equal(row("profile:home")?.footer, "saved, not applied yet");
  tui.escape();

  const overridden = await start(t, {
    view: {
      report: report({
        profileSource: "environment",
        environmentProfile: "work",
      }),
      saved: { profile: "home" },
    },
  });
  overridden.tui.press("model-profiles.config");
  const second = (await overridden.dialog(1)) as unknown as typeof list;
  assert.equal(
    second.options.find((option) => option.value === "profile:home")?.footer,
    "saved, applies once the variable is gone",
  );
});

test("a pick made in a session names it, and the toast says what the pick did to that session", async (t) => {
  const { tui, dialog, toast } = await start(t);
  tui.route = { type: "session", sessionID: "ses_1" };
  const answers: [unknown, string, string][] = [
    [
      { switched: "local/qwen" },
      "Using home. This session now uses local/qwen.",
      "success",
    ],
    [
      { same: "local/qwen" },
      "Using home. This session stays on local/qwen.",
      "success",
    ],
    [
      { kept: "openai/gpt-6#high", agent: "build" },
      "Using home for new sessions; this session keeps openai/gpt-6#high, which no profile gives build now.",
      "success",
    ],
    [
      { failed: "Session not found: ses_1" },
      "Using home for new sessions; this session could not be switched (Session not found: ses_1).",
      "warning",
    ],
    // An answer about the session the TUI cannot read is not guessed at.
    [{ moved: true }, "Using home for new sessions and subagents.", "success"],
    [
      { kept: "openai/gpt-6" },
      "Using home for new sessions and subagents.",
      "success",
    ],
  ];
  for (const [index, [session, message, variant]] of answers.entries()) {
    tui.select = async () => ({
      view: { report: report({ profile: "home", profileSource: "saved" }) },
      session,
    });
    tui.press("model-profiles.config");
    (await dialog(index + 1)).choose("profile:home");
    const shown = await toast(index + 1);
    assert.equal(shown.message, message);
    assert.equal(shown.variant, variant);
    assert.deepEqual(tui.calls.at(-1)?.input, {
      profile: "home",
      sessionID: "ses_1",
    });
  }
});

test("a session with a model choice not sent yet is left to it, and the toast says so", async (t) => {
  const { tui, dialog, toast } = await start(t);
  tui.route = { type: "session", sessionID: "ses_1" };
  tui.sessions.set("ses_1", {
    model: { providerID: "anthropic", id: "claude-opus" },
  });
  tui.select = async () => ({
    view: { report: report({ profile: "home", profileSource: "saved" }) },
  });
  // The model the prompt would send is another one: picked by hand, or the model of an agent switched to.
  tui.selected = { providerID: "openai", modelID: "gpt-6", variant: "high" };
  tui.press("model-profiles.config");
  (await dialog(1)).choose("profile:home");
  assert.equal(
    (await toast(1)).message,
    "Using home for new sessions; this session was left alone, since it has a model or agent choice you have not sent yet.",
  );
  assert.deepEqual(tui.calls.at(-1)?.input, { profile: "home" });

  // A variant picked by hand is a choice too.
  tui.selected = {
    providerID: "anthropic",
    modelID: "claude-opus",
    variant: "high",
  };
  tui.press("model-profiles.config");
  (await dialog(2)).choose("profile:home");
  await toast(2);
  assert.deepEqual(tui.calls.at(-1)?.input, { profile: "home" });

  // The prompt's model is the session's own, and "default" is no variant, as OpenCode has it.
  tui.selected = { providerID: "anthropic", modelID: "claude-opus" };
  tui.sessions.set("ses_1", {
    model: { providerID: "anthropic", id: "claude-opus", variant: "default" },
  });
  tui.press("model-profiles.config");
  (await dialog(3)).choose("profile:home");
  await toast(3);
  assert.deepEqual(tui.calls.at(-1)?.input, {
    profile: "home",
    sessionID: "ses_1",
  });
});

test("a builtins entry a built-in does not use is shown on its ref, not as a problem", async (t) => {
  const { tui, dialog } = await start(t, {
    view: {
      report: report(),
      yielded: [{ agent: "title", ref: "support", model: "openai/gpt-6-luna" }],
    },
  });
  assert.equal(tui.toasts.length, 0);
  tui.press("model-profiles.config");
  const list = await dialog(1);
  assert.equal(
    list.options.find((option) => option.value === "ref:support")?.description,
    "title; title keeps its own model",
  );
  assert.equal(
    list.options.some((option) => option.value.startsWith("notice:")),
    false,
  );
  list.choose("ref:support");
  const details = await dialog(2);
  assert.deepEqual(
    details.options.find((option) => option.title === "Not used by")
      ?.description,
    "title, which sets openai/gpt-6-luna itself",
  );
});

test("a pick made in the TUI reaches the server plugin and changes the agents' models", async (t) => {
  const project = await temporaryProject(
    t,
    `{
      "defaults": { "coding": "openai/gpt-6-luna" },
      "profiles": { "work": { "coding": "anthropic/claude-opus" }, "home": { "coding": "local/qwen" } },
    }`,
  );
  t.mock.method(console, "warn", () => undefined);
  const fake = new FakeServer(project.directory);
  fake.builtIn = ["build"];
  fake.agents = [agent("build", { modelRef: "coding" })];
  fake.models = [model("openai/gpt-6-luna"), model("anthropic/claude-opus")];
  const stopServer = await createServerPlugin(host, {
    watchRetryDelay: 1,
    startupCheckDelay: 60_000,
    environment: project.environment,
  }).setup(fake.context());
  fake.activate();
  t.after(async () => {
    if (typeof stopServer === "function") {
      await stopServer();
    }
  });
  const { tui, dialog, toast } = await start(t, {
    directory: project.directory,
    view: (input?: unknown) => fake.handlers.view(input),
    prepare: (prepared) => {
      prepared.select = (input) => fake.handlers.select(input);
    },
  });
  // The view the TUI part reads when it starts is also the server part's first check.
  await fake.handlers.view({});
  assert.equal(fake.agentModel("build"), "openai/gpt-6-luna");

  tui.press("model-profiles.config");
  (await dialog(1)).choose("profile:work");
  assert.equal(
    (await toast(1)).message,
    "Using work for new sessions and subagents.",
  );
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");

  // A profile whose model is not offered: the pick is kept and the fallback comes back with the answer.
  tui.press("model-profiles.config");
  const list = await dialog(2);
  assert.equal(list.current, "profile:work");
  list.choose("profile:home");
  const warned = await toast(2);
  assert.equal(warned.variant, "warning");
  assert.match(
    warned.message,
    /^Using home for new sessions and subagents\.\nRef "coding" uses local\/qwen/,
  );
  assert.equal(fake.agentModel("build"), undefined);
  // The server's own report of the same fallback is not toasted a second time.
  for (const { name, data } of fake.emitted) {
    await tui.emit(name, data, project.directory);
  }
  assert.equal(tui.toasts.length, 2);
});
