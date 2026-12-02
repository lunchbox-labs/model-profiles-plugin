import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type TestContext, test } from "node:test";
import {
  readSavedSelection,
  saveSelection,
} from "@lunchbox-labs/model-profiles-core";
import {
  type ModelConfigView,
  type SelectResult,
  createServerPlugin,
  placementAttempts,
  placementWindow,
  readAvailableModels,
  rememberedAgents,
  rememberedModels,
  watchAttemptLimit,
} from "@lunchbox-labs/model-profiles-core/v2";
import { host } from "../src/host.ts";
import server from "../src/server.ts";
import {
  FakeServer,
  agent,
  eventually,
  model,
  pause,
  temporaryProject,
} from "./fakes.ts";

const models = `{
  // Refs every profile starts from.
  "defaults": {
    "reasoning": { "model": "openai/gpt-6#high", "temperature": 0.2, "reasoningEffort": "high" },
    "coding": "openai/gpt-6-luna",
    "support": "anthropic/claude-haiku",
  },
  "defaultProfile": "work",
  "profiles": {
    "work": { "coding": { "model": "anthropic/claude-opus", "top_p": 0.9, "thinking": { "budget": 4 } } },
    "home": { "coding": "local/qwen" },
  },
  "builtins": { "title": "support", "explore": "support" },
}`;

const offered = [
  model("openai/gpt-6", ["low", "high"]),
  model("openai/gpt-6-luna"),
  model("anthropic/claude-opus"),
  model("anthropic/claude-haiku"),
];

/** A models file without profiles, to edit the one a test started with. */
const plain = (coding: string) =>
  `{ "defaults": { "reasoning": "openai/gpt-6#high", "coding": "${coding}" } }`;

const stoppedWatching =
  "Model Profiles stopped watching OpenCode for model and config changes, so refs may be out of date; opening /model-config checks them and starts watching again.";

interface Started {
  fake: FakeServer;
  /** What the plugin had done when its setup returned, before OpenCode registered its config. */
  afterSetup: { modelLists: number };
  configFile: string;
  environment: NodeJS.ProcessEnv;
  warnings: () => string[];
  view: () => Promise<ModelConfigView>;
  select: (input: unknown) => Promise<SelectResult>;
  stop: () => Promise<void>;
}

async function start(
  t: TestContext,
  given: {
    models?: string | null;
    agents?: FakeServer["agents"];
    offered?: unknown;
    options?: unknown;
    environment?: NodeJS.ProcessEnv;
    prepare?: (fake: FakeServer) => void;
    /** False to leave the plugin where its setup ended: nothing has asked it for a check yet. */
    settle?: boolean;
    /** False when OpenCode's events about the end of activation never reach the plugin. */
    announced?: boolean;
    /** False to stop where the plugin's setup returned, while OpenCode still activates its own plugins. */
    activate?: boolean;
    startupCheckDelay?: number;
    /** How long the plugin waits for word that activation ended; a minute unless OpenCode never says so. */
    activationGrace?: number;
    promptWait?: number;
    now?: () => number;
  } = {},
): Promise<Started> {
  const project = await temporaryProject(
    t,
    given.models === null ? undefined : (given.models ?? models),
  );
  const environment = { ...project.environment, ...given.environment };
  const warn = t.mock.method(console, "warn", () => undefined);
  const fake = new FakeServer(project.directory, given.options);
  fake.agents = given.agents ?? [
    agent("build", { modelRef: "coding" }),
    agent("plan", { modelRef: "reasoning" }),
    agent("title"),
    agent("explore"),
    agent("general", { model: "openai/gpt-6-luna" }),
  ];
  // OpenCode's own agents exist before the plugin starts; what its config says about them is added afterwards.
  fake.builtIn = fake.agents
    .map((entry) => entry.id)
    .filter((id) => host.builtInAgents.includes(id));
  fake.models = given.offered ?? offered;
  given.prepare?.(fake);
  const cleanup = await createServerPlugin(host, {
    watchRetryDelay: 1,
    startupCheckDelay: given.startupCheckDelay ?? 60_000,
    activationGrace:
      given.activationGrace ?? (given.announced === false ? 1 : 60_000),
    ...(given.promptWait === undefined ? {} : { promptWait: given.promptWait }),
    environment,
    ...(given.now === undefined ? {} : { now: given.now }),
  }).setup(fake.context());
  const afterSetup = { modelLists: fake.modelLists };
  if (given.activate !== false) {
    fake.activate({ silent: given.announced === false });
  }
  if (given.settle !== false && given.activate !== false) {
    // The check OpenCode's events ask for once activation has ended; counts start after it.
    await fake.handlers.view({});
    fake.reloads = 0;
  }
  let stopped = false;
  const stop = async () => {
    if (!stopped && typeof cleanup === "function") {
      stopped = true;
      await cleanup();
    }
  };
  t.after(stop);
  return {
    fake,
    afterSetup,
    configFile: project.configFile,
    environment,
    warnings: () => warn.mock.calls.map((call) => String(call.arguments[0])),
    view: async () => (await fake.handlers.view({})) as ModelConfigView,
    select: async (input) =>
      (await fake.handlers.select(input)) as SelectResult,
    stop,
  };
}

test("the package's server export is a plugin definition with the id the TUI part calls", () => {
  assert.equal(server.id, "model-profiles");
  assert.equal(typeof server.setup, "function");
});

test("each agent gets its ref's model, and the declared modelRef never reaches a request body", async (t) => {
  const { fake, view } = await start(t);
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");
  assert.equal(fake.agentModel("plan"), "openai/gpt-6#high");
  // Built-ins take their refs from models.jsonc; an agent with its own model and no ref keeps it.
  assert.equal(fake.agentModel("title"), "anthropic/claude-haiku");
  assert.equal(fake.agentModel("explore"), "anthropic/claude-haiku");
  assert.equal(fake.agentModel("general"), "openai/gpt-6-luna");
  for (const built of fake.current().values()) {
    assert.deepEqual(built.request.body, {});
  }
  const { report, saved, defaultProfile } = await view();
  assert.equal(report.profile, "work");
  assert.equal(report.profileSource, "defaultProfile");
  assert.deepEqual(report.profiles, ["work", "home"]);
  assert.deepEqual(report.notices, []);
  assert.equal(saved, undefined);
  assert.equal(defaultProfile, "work");
  assert.deepEqual(
    report.refs.map((ref) => [ref.ref, ref.model, ref.source, ref.agents]),
    [
      ["coding", "anthropic/claude-opus", "profile", ["build"]],
      ["reasoning", "openai/gpt-6", "defaults", ["plan"]],
      ["support", "anthropic/claude-haiku", "defaults", ["title", "explore"]],
    ],
  );
});

test("the models file comes from the plugin's options, relative to the config directory", async (t) => {
  const { environment, configFile } = await temporaryProject(t);
  const custom = path.join(path.dirname(configFile), "team", "refs.jsonc");
  await mkdir(path.dirname(custom), { recursive: true });
  await writeFile(custom, `{ "defaults": { "coding": "openai/gpt-6-luna" } }`);
  t.mock.method(console, "warn", () => undefined);
  const fake = new FakeServer(path.dirname(configFile), {
    configFile: "team/refs.jsonc",
  });
  fake.builtIn = ["build"];
  fake.agents = [agent("build", { modelRef: "coding" })];
  fake.models = offered;
  const cleanup = await createServerPlugin(host, {
    watchRetryDelay: 1,
    startupCheckDelay: 60_000,
    environment,
  }).setup(fake.context());
  t.after(async () => {
    if (typeof cleanup === "function") {
      await cleanup();
    }
  });
  fake.activate();
  const view = (await fake.handlers.view({})) as ModelConfigView;
  assert.equal(fake.agentModel("build"), "openai/gpt-6-luna");
  assert.equal(view.report.configFile, custom);
});

test("a ref whose model OpenCode does not offer is left unapplied and reported", async (t) => {
  const { fake, view, warnings } = await start(t, {
    environment: { OPENCODE_MODEL_PROFILE: "home" },
  });
  // The agent keeps the model OpenCode gives it, so OpenCode never has to refuse a request for a missing one.
  assert.equal(fake.agentModel("build"), undefined);
  assert.equal(fake.agentModel("plan"), "openai/gpt-6#high");
  const { report } = await view();
  assert.equal(report.profile, "home");
  assert.equal(report.profileSource, "environment");
  assert.equal(report.environmentProfile, "home");
  const notice =
    'Ref "coding" uses local/qwen, but provider "local" is not connected; build falls back to OpenCode\'s model until you fix the ref or pick another profile.';
  assert.deepEqual(report.notices, [notice]);
  assert.equal(
    report.refs.find((ref) => ref.ref === "coding")?.unavailable,
    true,
  );
  await eventually(
    () => fake.emitted.length === 1,
    "the TUI was not told about the fallback",
  );
  assert.deepEqual(fake.emitted, [
    { name: "changed", data: { notices: [notice] } },
  ]);
  assert.deepEqual(warnings(), [`model-profiles: ${notice}`]);
});

test("refs are applied unchecked while OpenCode lists no models, and checked once it lists them", async (t) => {
  const { fake, view } = await start(t, {
    offered: [],
    environment: { OPENCODE_MODEL_PROFILE: "home" },
  });
  // No provider has connected yet, so nothing says local/qwen is missing.
  assert.equal(fake.agentModel("build"), "local/qwen");
  assert.deepEqual((await view()).report.notices, []);
  assert.equal(fake.reloads, 0);

  fake.models = offered;
  fake.stream.push({
    type: "model.updated",
    location: { directory: fake.directory },
  });
  await eventually(() => fake.reloads === 1, "the agents were not reloaded");
  assert.equal(fake.agentModel("build"), undefined);
  assert.equal((await view()).report.notices.length, 1);

  // The same list again changes nothing, so the agents are not rebuilt for it.
  fake.stream.push({
    type: "model.updated",
    location: { directory: fake.directory },
  });
  await pause();
  assert.equal(fake.reloads, 1);

  // Every provider disconnects: nothing is known to be missing again.
  fake.models = [];
  fake.stream.push({
    type: "model.updated",
    location: { directory: fake.directory },
  });
  await eventually(() => fake.reloads === 2, "the agents were not reloaded");
  assert.equal(fake.agentModel("build"), "local/qwen");
  assert.deepEqual((await view()).report.notices, []);
});

test("a reload OpenCode refuses is logged and asked for again at the next refresh", async (t) => {
  const { fake, configFile, view, warnings } = await start(t);
  fake.reloadFailure = "agents are busy";
  await writeFile(configFile, plain("openai/gpt-6-luna"));
  fake.stream.push({ type: "config.updated" });
  const refused =
    "model-profiles: Could not refresh model refs (agents are busy); the last ones stay applied.";
  await eventually(
    () => warnings().includes(refused),
    "the refused reload was not logged",
  );
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");

  // Nothing changed since, but the reload is still owed.
  fake.reloadFailure = undefined;
  await view();
  assert.equal(fake.reloads, 1);
  assert.equal(fake.agentModel("build"), "openai/gpt-6-luna");
});

test("a variant the model does not offer is dropped with a notice, and the model is still applied", async (t) => {
  const { fake, view } = await start(t, {
    models: `{ "defaults": {
      "a": "openai/gpt-6#turbo",
      "b": "openai/gpt-6#default",
      "c": { "model": "openai/gpt-6", "variant": "low" },
    } }`,
    agents: [
      agent("one", { modelRef: "a" }),
      agent("two", { modelRef: "a" }),
      agent("three", { modelRef: "b" }),
      agent("four", { modelRef: "c" }),
    ],
  });
  assert.equal(fake.agentModel("one"), "openai/gpt-6");
  assert.equal(fake.agentModel("two"), "openai/gpt-6");
  // "default" is OpenCode's name for a model without a variant, so it is always offered.
  assert.equal(fake.agentModel("three"), "openai/gpt-6#default");
  assert.equal(fake.agentModel("four"), "openai/gpt-6#low");
  assert.deepEqual((await view()).report.notices, [
    'Ref "a" asks for variant "turbo", which openai/gpt-6 does not offer; one, two use the model\'s default variant.',
  ]);
});

test("a builtins entry for an agent this project does not have is reported instead of creating the agent", async (t) => {
  const { fake, view } = await start(t, {
    agents: [agent("build", { modelRef: "coding" }), agent("title")],
  });
  assert.equal(fake.current().has("explore"), false);
  assert.equal(fake.agentModel("title"), "anthropic/claude-haiku");
  assert.deepEqual((await view()).report.notices, [
    "builtins.explore is ignored: OpenCode has no explore agent in this project.",
  ]);
});

test("problems with a ref are reported and the other agents still get their models", async (t) => {
  const { fake, view } = await start(t, {
    agents: [
      agent("build", { modelRef: "missing" }),
      agent("plan", { modelRef: 3 }),
      agent("review", { modelRef: "reasoning", model: "openai/gpt-6-luna" }),
      agent("title"),
      agent("explore"),
    ],
  });
  assert.equal(fake.agentModel("build"), undefined);
  assert.equal(fake.agentModel("plan"), undefined);
  // A ref wins over the agent's own model.
  assert.equal(fake.agentModel("review"), "openai/gpt-6#high");
  assert.deepEqual(fake.current().get("plan")?.request.body, {});
  const { notices } = (await view()).report;
  assert.equal(notices.length, 2);
  assert.match(notices[0], /^Agent plan has a modelRef that is not a ref name/);
  assert.match(notices[1], /^Ref "missing" is not defined in profile "work"/);
});

test("without a models file, agents keep OpenCode's models and a declared modelRef is reported", async (t) => {
  const { fake, view, configFile } = await start(t, { models: null });
  assert.equal(fake.agentModel("build"), undefined);
  assert.deepEqual(fake.current().get("build")?.request.body, {});
  assert.deepEqual((await view()).report.notices, [
    `No models file at ${configFile}; agents with a modelRef keep OpenCode's model.`,
  ]);
});

test("a failure while applying refs never leaves the transform, and is reported", async (t) => {
  const { fake, view, warnings } = await start(t, {
    prepare: (prepared) => {
      prepared.editorFailure = "editor went away";
    },
  });
  // OpenCode turns a plugin off when its transform throws, which would also drop its hooks and RPC methods.
  assert.doesNotThrow(() => fake.current());
  const notice =
    "Model refs were not applied (editor went away); agents keep OpenCode's models.";
  const first = await view();
  assert.deepEqual(first.report.notices, [notice]);
  assert.deepEqual(first.report.refs, []);
  assert.ok(warnings().includes(`model-profiles: ${notice}`));

  // The next rebuild that works applies the refs again.
  fake.editorFailure = undefined;
  await writeFile(
    first.report.configFile,
    models.replace('"defaultProfile": "work",', ""),
  );
  const second = await view();
  assert.deepEqual(second.report.notices, []);
  assert.equal(fake.agentModel("build"), "openai/gpt-6-luna");
});

const moved = (fake: FakeServer) => fake.registrations - 1;

test("OpenCode registers its config's agents after the plugin, so the transform moves behind them", async (t) => {
  const { fake, afterSetup, warnings } = await start(t, {
    settle: false,
    agents: [
      agent("build", { modelRef: "coding" }),
      agent("review", { modelRef: "reasoning", model: "openai/gpt-6-luna" }),
      agent("title"),
      agent("explore"),
    ],
  });
  // Nothing reads OpenCode's models during setup: its own provider plugins have not registered yet.
  assert.equal(afterSetup.modelLists, 0);
  // The event OpenCode publishes when activation ends is what asks for the check.
  await eventually(
    () => fake.agentModel("review") === "openai/gpt-6#high",
    "the config's agent did not get its ref's model",
  );
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");
  assert.equal(fake.agentModel("title"), "anthropic/claude-haiku");
  for (const built of fake.current().values()) {
    assert.deepEqual(built.request.body, {});
  }
  assert.equal(moved(fake), 1);
  assert.equal(fake.disposals, 1);
  await pause();
  // One move is enough, and nothing about the build made before it is announced.
  assert.equal(moved(fake), 1);
  assert.deepEqual(fake.emitted, []);
  assert.deepEqual(warnings(), []);
});

test("the first check still runs when OpenCode's events about activation were missed", async (t) => {
  const { fake } = await start(t, {
    settle: false,
    announced: false,
    startupCheckDelay: 5,
  });
  await eventually(
    () => fake.agentModel("build") === "anthropic/claude-opus",
    "the startup check did not run",
  );
  assert.equal(moved(fake), 1);
});

test("a ref wins over the agent's own model, and an agent's own model wins over builtins", async (t) => {
  const { fake, view } = await start(t, {
    agents: [
      agent("review", { modelRef: "reasoning", model: "openai/gpt-6-luna" }),
      // What OpenCode makes of `small_model`: the title agent's own model.
      agent("title", { model: "openai/gpt-6-luna" }),
      agent("explore"),
    ],
  });
  assert.equal(fake.agentModel("review"), "openai/gpt-6#high");
  assert.equal(fake.agentModel("title"), "openai/gpt-6-luna");
  assert.equal(fake.agentModel("explore"), "anthropic/claude-haiku");
  const { report, yielded } = await view();
  assert.deepEqual(report.notices, []);
  assert.deepEqual(report.refs.find((ref) => ref.ref === "support")?.agents, [
    "explore",
  ]);
  // The builtins entry the title agent does not use is information for /model-config, not a problem.
  assert.deepEqual(yielded, [
    { agent: "title", ref: "support", model: "openai/gpt-6-luna" },
  ]);
});

test("a built-in the config disables is reported for its builtins entry once the transform runs after the config", async (t) => {
  const { fake, view } = await start(t, {
    prepare: (prepared) => {
      prepared.removed = ["explore"];
    },
  });
  assert.equal(fake.current().has("explore"), false);
  assert.deepEqual((await view()).report.notices, [
    "builtins.explore is ignored: OpenCode has no explore agent in this project.",
  ]);
});

test("an agent the config adds later is picked up without another move", async (t) => {
  const { fake } = await start(t);
  assert.equal(moved(fake), 1);
  fake.agents.push(agent("docs", { modelRef: "support" }));
  fake.agentsChanged();
  await eventually(
    () => fake.agentModel("docs") === "anthropic/claude-haiku",
    "the new agent did not get its ref's model",
  );
  await pause();
  assert.equal(moved(fake), 1);

  // A changed plugin set makes OpenCode register its config again, behind the plugin.
  fake.activate();
  await eventually(() => moved(fake) === 2, "the transform did not move again");
  assert.equal(fake.agentModel("docs"), "anthropic/claude-haiku");
  assert.deepEqual(fake.current().get("docs")?.request.body, {});
});

test("the transform stops moving after three tries in ten seconds and says which agents are affected", async (t) => {
  let clock = 1_000_000;
  const { fake, view, warnings } = await start(t, {
    now: () => clock,
    prepare: (prepared) => {
      // Another plugin that sets build's model after whatever ran before it.
      prepared.alwaysLast = (editor) => {
        editor.update("build", (edited) => {
          edited.model = { providerID: "local", id: "qwen" };
        });
      };
    },
  });
  const notice =
    "Model refs may not be applied to build: something changes OpenCode's agents after Model Profiles, and moving behind it 3 times did not help. Opening /model-config checks again.";
  assert.equal(moved(fake), placementAttempts);
  assert.deepEqual((await view()).report.notices, [notice]);
  assert.equal(moved(fake), placementAttempts);
  assert.ok(warnings().includes(`model-profiles: ${notice}`));
  await eventually(
    () => fake.emitted.length === 1,
    "the TUI was not told that refs may not be applied",
  );

  // Once the window has passed, a check tries again.
  clock += placementWindow + 1;
  await view();
  assert.equal(moved(fake), placementAttempts * 2);

  // A changed plugin set clears the window at once.
  fake.streams.at(-1)!.push({
    type: "plugin.updated",
    location: { directory: fake.directory },
  });
  await eventually(
    () => moved(fake) === placementAttempts * 3,
    "the changed plugin set did not allow more moves",
  );

  // The other plugin is gone: the notice goes with it, without another move.
  fake.alwaysLast = undefined;
  fake.agentsChanged();
  await eventually(
    () => fake.agentModel("build") === "anthropic/claude-opus",
    "the ref was not applied",
  );
  assert.deepEqual((await view()).report.notices, []);
  assert.equal(moved(fake), placementAttempts * 3);
});

test("a move OpenCode refuses leaves the earlier registration working and is tried again", async (t) => {
  const { fake, view, warnings } = await start(t, {
    settle: false,
    prepare: (prepared) => {
      prepared.agents.push(agent("review", { modelRef: "reasoning" }));
    },
  });
  fake.transformFailure = "registry is closed";
  const first = (await fake.handlers.view({})) as ModelConfigView;
  const notice =
    "Model Profiles could not move behind OpenCode's own agent setup (registry is closed), so refs declared in agent definitions may not be applied; opening /model-config tries again.";
  assert.deepEqual(first.report.notices, [notice]);
  assert.equal(moved(fake), 0);
  assert.equal(fake.disposals, 0);
  // The registration from setup still applies what it can see: the built-ins' entries in models.jsonc.
  assert.equal(fake.agentModel("title"), "anthropic/claude-haiku");
  assert.equal(fake.agentModel("review"), undefined);
  assert.ok(warnings().includes(`model-profiles: ${notice}`));

  fake.transformFailure = undefined;
  const second = await view();
  assert.deepEqual(second.report.notices, []);
  assert.equal(moved(fake), 1);
  assert.equal(fake.agentModel("review"), "openai/gpt-6#high");
});

test("a moved registration OpenCode will not remove does nothing from then on", async (t) => {
  const { fake, view, warnings } = await start(t, {
    prepare: (prepared) => {
      prepared.disposeFailure = "scope is closed";
    },
  });
  assert.equal(moved(fake), 1);
  assert.equal(fake.disposals, 0);
  assert.ok(
    warnings().includes(
      "model-profiles: Could not remove the agent step that was moved (scope is closed); it stays registered and does nothing.",
    ),
  );
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");
  const { report } = await view();
  assert.deepEqual(report.notices, []);
  assert.deepEqual(report.refs.find((ref) => ref.ref === "coding")?.agents, [
    "build",
  ]);
});

test("when OpenCode cannot list its agents the placement check is skipped and logged", async (t) => {
  const { fake, view, warnings } = await start(t, { settle: false });
  fake.listFailure = "not ready";
  await fake.handlers.view({});
  assert.equal(moved(fake), 0);
  assert.ok(
    warnings().includes(
      "model-profiles: Could not read OpenCode's agents (not ready).",
    ),
  );
  fake.listFailure = undefined;
  await view();
  assert.equal(moved(fake), 1);
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");
});

test("a model list read before activation ended is not used, so a provider OpenCode's config defines is not reported missing", async (t) => {
  const { fake, view, warnings } = await start(t, {
    activate: false,
    startupCheckDelay: 1,
    environment: { OPENCODE_MODEL_PROFILE: "home" },
    // What OpenCode lists before its config's providers register.
    offered,
    prepare: (prepared) => {
      prepared.modelsOnceActive = [...offered, model("local/qwen")];
    },
  });
  // The TUI asks while OpenCode is still activating, and the startup timer runs out too.
  const early = view();
  await pause();
  assert.equal(fake.modelLists, 0);
  assert.deepEqual(fake.emitted, []);
  assert.deepEqual(warnings(), []);

  // The answer waits for the end of activation, and is made from the list as it is then.
  fake.activate();
  assert.deepEqual((await early).report.notices, []);
  assert.equal(fake.agentModel("build"), "local/qwen");
  assert.deepEqual(fake.emitted, []);
  assert.deepEqual(warnings(), []);
  assert.notEqual(fake.modelLists, 0);
});

test("without word from OpenCode, /model-config is answered after a while, but OpenCode's model list does not count yet", async (t) => {
  const { fake, view, warnings } = await start(t, {
    settle: false,
    announced: false,
    activationGrace: 5,
    environment: { OPENCODE_MODEL_PROFILE: "home" },
  });
  const answered = await view();
  // The refs are placed behind the config unchecked: a slow activation may still be registering providers.
  assert.equal(answered.report.profile, "home");
  assert.deepEqual(answered.report.notices, []);
  assert.equal(fake.agentModel("build"), "local/qwen");
  assert.equal(fake.modelLists, 0);
  assert.deepEqual(fake.emitted, []);
  assert.deepEqual(warnings(), []);
});

test("providers that register after the grace timer are checked once OpenCode says its models changed", async (t) => {
  const { fake, view } = await start(t, {
    settle: false,
    announced: false,
    activationGrace: 1,
    startupCheckDelay: 1,
    environment: { OPENCODE_MODEL_PROFILE: "home" },
    // A slow start: OpenCode's config provider has not registered when the grace timer runs out.
    offered,
  });
  assert.deepEqual((await view()).report.notices, []);
  await pause();
  // Nothing is said about a provider that may still be on its way.
  assert.equal(fake.modelLists, 0);
  assert.equal(fake.emitted.length, 0);

  // OpenCode publishes model.updated when a provider registers, without a pick or /model-config.
  fake.models = [...offered, model("local/qwen")];
  fake.stream.push({
    type: "model.updated",
    location: { directory: fake.directory },
  });
  await eventually(
    () => fake.modelLists > 0,
    "the models were not read once OpenCode said they changed",
  );
  await pause();
  assert.equal(fake.agentModel("build"), "local/qwen");
  assert.equal(fake.emitted.length, 0);
  assert.deepEqual((await view()).report.notices, []);

  // From then on, a provider that goes missing is reported.
  fake.models = offered;
  fake.stream.push({
    type: "model.updated",
    location: { directory: fake.directory },
  });
  await eventually(
    () => fake.emitted.length > 0,
    "the missing provider was not reported",
  );
  assert.match(
    JSON.stringify(fake.emitted[0].data),
    /local\/qwen, but provider \\"local\\" is not connected/,
  );
  assert.equal(fake.agentModel("build"), undefined);
});

test("nothing is announced before OpenCode's activation ended or the grace timer ran out", async (t) => {
  const { fake } = await start(t, {
    activate: false,
    startupCheckDelay: 1,
    activationGrace: 60_000,
    agents: [agent("build", { modelRef: "coding" }), agent("title")],
  });
  // The startup check builds the agents and finds a problem while OpenCode still activates its own plugins.
  await eventually(() => fake.builds > 0, "the startup check did not run");
  await pause();
  assert.equal(fake.emitted.length, 0);

  fake.activate();
  await eventually(
    () => fake.emitted.length > 0,
    "the problem was not announced once activation ended",
  );
  assert.match(
    JSON.stringify(fake.emitted.at(-1)?.data),
    /builtins\.explore is ignored/,
  );
});

test("problems that do not rest on OpenCode's model list are announced once the grace timer ran out", async (t) => {
  const { fake, warnings } = await start(t, {
    settle: false,
    announced: false,
    activationGrace: 1,
    prepare: (prepared) => {
      prepared.subscribeFailure = "events are unavailable";
    },
  });
  // No event and no prompt ever says activation ended, and watching stops.
  await eventually(
    () => fake.emitted.length > 0,
    "the TUI was not told that watching stopped",
  );
  assert.deepEqual(fake.emitted, [
    { name: "changed", data: { notices: [stoppedWatching] } },
  ]);
  assert.ok(warnings().includes(`model-profiles: ${stoppedWatching}`));
  assert.equal(fake.modelLists, 0);
});

test("a pick before OpenCode's model list is trusted moves no session", async (t) => {
  const { fake, select } = await start(t, {
    settle: false,
    announced: false,
    activationGrace: 1,
  });
  const opus = { providerID: "anthropic", id: "claude-opus" };
  fake.sessions.set("ses_build", { agent: "build", model: opus });
  // "home" names a model OpenCode does not offer, which an unchecked pass applies all the same.
  const early = await select({ profile: "home", sessionID: "ses_build" });
  assert.equal(early.view.report.profile, "home");
  assert.equal(fake.agentModel("build"), "local/qwen");
  assert.equal(Object.hasOwn(early, "session"), false);
  assert.deepEqual(fake.sessions.get("ses_build")?.model, opus);
  assert.equal(fake.modelLists, 0);

  // Once OpenCode says its models changed, the list counts and a pick moves the session.
  fake.stream.push({
    type: "model.updated",
    location: { directory: fake.directory },
  });
  await eventually(
    () => fake.modelLists > 0,
    "the models were not read once OpenCode said they changed",
  );
  const later = await select({ profile: null, sessionID: "ses_build" });
  assert.deepEqual(later.session, { switched: "openai/gpt-6-luna" });
  assert.equal(fake.switches.length, 1);
});

test("a prompt is word enough that activation ended, without the grace timer", async (t) => {
  const { fake } = await start(t, {
    settle: false,
    announced: false,
    activationGrace: 60_000,
  });
  // The TUI asks before anything said activation ended, so the answer waits.
  let answered = false;
  const early = fake.handlers.view({}).then((answer) => {
    answered = true;
    return answer as ModelConfigView;
  });
  await pause();
  assert.equal(answered, false);
  await fake.prompt();
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");
  assert.notEqual(fake.modelLists, 0);
  assert.equal((await early).report.profile, "work");
});

test("a check before OpenCode said activation ended places refs, and the first prompt still waits for one that reads the models", async (t) => {
  const { fake } = await start(t, {
    settle: false,
    announced: false,
    activationGrace: 60_000,
    startupCheckDelay: 1,
    environment: { OPENCODE_MODEL_PROFILE: "home" },
  });
  await eventually(
    () => fake.agentModel("build") === "local/qwen",
    "the startup check did not place the refs",
  );
  assert.equal(fake.modelLists, 0);
  assert.deepEqual(fake.emitted, []);

  // OpenCode does not offer the profile's model, which only a check that reads its models finds.
  await fake.prompt();
  assert.notEqual(fake.modelLists, 0);
  assert.equal(fake.agentModel("build"), undefined);
  await eventually(
    () => fake.emitted.length > 0,
    "the check the prompt waited for announced nothing",
  );
});

test("a disposed plugin releases the answers and prompts that wait for its first check", async (t) => {
  const waiting = await start(t, {
    settle: false,
    announced: false,
    activationGrace: 60_000,
  });
  let answered = false;
  const early = waiting.fake.handlers.view({}).then(() => {
    answered = true;
  });
  await pause();
  assert.equal(answered, false);
  await waiting.stop();
  await eventually(() => answered, "the answer still waits");
  await early;

  const prompting = await start(t, {
    settle: false,
    announced: false,
    activationGrace: 60_000,
    promptWait: 60_000,
  });
  // OpenCode holds up the check the prompt waits for.
  let release = (): void => undefined;
  prompting.fake.listGate = new Promise((resolve) => {
    release = resolve;
  });
  let prompted = false;
  const prompt = prompting.fake.prompt().then(() => {
    prompted = true;
  });
  await pause();
  assert.equal(prompted, false);
  await prompting.stop();
  await eventually(() => prompted, "the prompt still waits");
  await prompt;
  release();
});

test("the first prompt after a start waits for the check that follows activation", async (t) => {
  const { fake, stop } = await start(t, { settle: false, announced: false });
  // Nothing has asked for a check: OpenCode's config still runs behind the plugin's transform.
  assert.equal(fake.agentModel("build"), undefined);
  await fake.prompt();
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");
  assert.equal(moved(fake), 1);
  assert.ok(fake.modelLists > 0);

  // Later prompts have nothing to wait for.
  const { builds, reloads } = fake;
  await fake.prompt();
  assert.equal(fake.builds, builds);
  assert.equal(fake.reloads, reloads);
  await stop();
  await fake.prompt();
});

test("a prompt does not wait longer than its limit for the first check", async (t) => {
  const { fake } = await start(t, {
    settle: false,
    announced: false,
    promptWait: 5,
  });
  let release = (): void => undefined;
  fake.listGate = new Promise((resolve) => {
    release = resolve;
  });
  const before = Date.now();
  await fake.prompt();
  assert.ok(Date.now() - before < 2_000);
  // The check is still running, so the next prompt waits for it too, and no longer than the first.
  await fake.prompt();
  release();
  fake.listGate = undefined;
  await eventually(
    () => fake.agentModel("build") === "anthropic/claude-opus",
    "the check did not finish once OpenCode answered",
  );
});

test("a request on the ref's model gets the ref's settings; one on another model keeps OpenCode's", async (t) => {
  const { fake } = await start(t);
  assert.deepEqual(
    fake.request("generate", {
      agent: "plan",
      model: "openai/gpt-6",
      options: { temperature: 1, maxTokens: 100 },
    }),
    { temperature: 0.2, maxTokens: 100, reasoningEffort: "high" },
  );
  // Nested provider options merge over what OpenCode built; the ref's values win.
  assert.deepEqual(
    fake.request("context", {
      agent: "build",
      model: "anthropic/claude-opus",
      options: { thinking: { type: "enabled", budget: 1 } },
    }),
    { topP: 0.9, thinking: { type: "enabled", budget: 4 } },
  );
  assert.deepEqual(
    fake.request("compaction", {
      agent: "build",
      model: "anthropic/claude-opus",
    }),
    { topP: 0.9, thinking: { budget: 4 } },
  );
  // A model picked by hand for the session is not the ref's model.
  assert.deepEqual(
    fake.request("generate", {
      agent: "plan",
      model: "openai/gpt-6-luna",
      options: { temperature: 1 },
    }),
    { temperature: 1 },
  );
  // An agent without a ref, and a request with no agent the plugin knows, are left alone.
  assert.deepEqual(
    fake.request("generate", { agent: "general", model: "openai/gpt-6-luna" }),
    {},
  );
  assert.deepEqual(
    fake.request("generate", { agent: "unknown", model: "openai/gpt-6" }),
    {},
  );
});

test("a compaction request on the compaction agent's model gets that agent's ref settings", async (t) => {
  const { fake } = await start(t, {
    models: `{
      "defaults": {
        "coding": { "model": "anthropic/claude-opus", "top_p": 0.9 },
        "summaries": { "model": "anthropic/claude-haiku", "temperature": 0.1 },
      },
      "builtins": { "compaction": "summaries" },
    }`,
    agents: [agent("build", { modelRef: "coding" }), agent("compaction")],
  });
  // OpenCode names the session's agent on the request and runs it on the compaction agent's model.
  assert.deepEqual(
    fake.request("compaction", {
      agent: "build",
      model: "anthropic/claude-haiku",
    }),
    { temperature: 0.1 },
  );
  // Without a model of its own the compaction agent uses the session's, and the session agent's settings fit.
  assert.deepEqual(
    fake.request("compaction", {
      agent: "build",
      model: "anthropic/claude-opus",
    }),
    { topP: 0.9 },
  );
  assert.deepEqual(
    fake.request("compaction", { agent: "build", model: "openai/gpt-6" }),
    {},
  );
});

test("title requests get the title agent's ref settings", async (t) => {
  const { fake } = await start(t, {
    models: `{
      "defaults": { "support": { "model": "anthropic/claude-haiku", "temperature": 0.5 } },
      "builtins": { "title": "support" },
    }`,
    agents: [agent("title")],
  });
  assert.deepEqual(fake.request("title", { model: "anthropic/claude-haiku" }), {
    temperature: 0.5,
  });
  assert.deepEqual(fake.request("title", { model: "openai/gpt-6" }), {});
});

test("a ref that is no longer applied stops setting request settings", async (t) => {
  const { fake, configFile, view } = await start(t);
  await writeFile(
    configFile,
    `{ "defaults": { "coding": "openai/gpt-6-luna" } }`,
  );
  await view();
  assert.equal(fake.agentModel("plan"), undefined);
  assert.deepEqual(
    fake.request("generate", { agent: "plan", model: "openai/gpt-6" }),
    {},
  );
});

test("a config change re-reads models.jsonc and reloads the agents; other locations' events are ignored", async (t) => {
  const { fake, configFile } = await start(t);
  assert.deepEqual(fake.stream.types, [
    "model.updated",
    "config.updated",
    "agent.updated",
    "plugin.updated",
  ]);
  await writeFile(configFile, plain("openai/gpt-6-luna"));
  fake.stream.push({
    type: "config.updated",
    location: { directory: path.join(fake.directory, "elsewhere") },
  });
  await pause();
  assert.equal(fake.reloads, 0);
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");

  // An event without a location is for every location.
  fake.stream.push({ type: "config.updated" });
  await eventually(() => fake.reloads === 1, "the agents were not reloaded");
  assert.equal(fake.agentModel("build"), "openai/gpt-6-luna");
});

test("changes that arrive during a refresh share one more pass", async (t) => {
  const { fake, configFile } = await start(t);
  await writeFile(configFile, plain("openai/gpt-6-luna"));
  for (let index = 0; index < 5; index += 1) {
    fake.stream.push({ type: "config.updated" });
  }
  await eventually(() => fake.reloads >= 1, "the agents were not reloaded");
  await pause();
  assert.equal(fake.reloads, 1);
});

test("when OpenCode cannot list its models, refs stay checked against the last list", async (t) => {
  const { fake, view, warnings } = await start(t, {
    environment: { OPENCODE_MODEL_PROFILE: "home" },
  });
  fake.models = new Error("providers are restarting");
  const { report } = await view();
  assert.equal(report.notices.length, 1);
  assert.equal(fake.agentModel("build"), undefined);
  assert.equal(fake.reloads, 0);
  assert.ok(
    warnings().includes(
      "model-profiles: Could not list OpenCode's models (providers are restarting); refs are checked against the last list.",
    ),
  );
});

test("a failed or ended event stream is subscribed to again, and changes made meanwhile are picked up", async (t) => {
  const { fake, configFile, view, warnings } = await start(t);
  const first = fake.stream;
  await writeFile(configFile, plain("openai/gpt-6-luna"));
  first.fail("connection reset");
  await eventually(
    () => fake.streams.length === 2,
    "the plugin did not subscribe again",
  );
  await eventually(() => fake.reloads === 1, "the missed change was not read");
  assert.equal(fake.agentModel("build"), "openai/gpt-6-luna");
  assert.ok(
    warnings().includes(
      "model-profiles: OpenCode's event stream failed (connection reset).",
    ),
  );

  // A stream that ends without an error is retried the same way.
  fake.stream.end();
  await eventually(
    () => fake.streams.length === 3,
    "the plugin did not subscribe after the stream ended",
  );
  assert.deepEqual((await view()).report.notices, []);
});

test("an event that arrives resets the count of failed subscriptions", async (t) => {
  const { fake, view } = await start(t);
  for (let round = 0; round < watchAttemptLimit + 2; round += 1) {
    const stream = fake.stream;
    stream.push({
      type: "model.updated",
      location: { directory: fake.directory },
    });
    stream.fail("connection reset");
    await eventually(
      () => fake.stream !== stream,
      "the plugin did not subscribe again",
    );
  }
  assert.deepEqual((await view()).report.notices, []);
});

test("after repeated failures the plugin stops watching and says so; opening /model-config starts it again", async (t) => {
  const { fake, configFile, view, warnings } = await start(t);
  fake.subscribeFailure = "events are unavailable";
  fake.stream.fail("connection reset");
  await eventually(
    () => fake.emitted.length === 1,
    "the TUI was not told that watching stopped",
  );
  assert.equal(fake.streams.length, 1);
  assert.deepEqual(fake.emitted, [
    { name: "changed", data: { notices: [stoppedWatching] } },
  ]);
  assert.ok(warnings().includes(`model-profiles: ${stoppedWatching}`));
  assert.ok(
    warnings().includes(
      "model-profiles: OpenCode's event stream failed (events are unavailable).",
    ),
  );

  // Nothing watches now, so an edit made after the last retry's check is not noticed until the dialog asks.
  await pause();
  await writeFile(configFile, plain("openai/gpt-6-luna"));
  await pause();
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");

  fake.subscribeFailure = undefined;
  const { report } = await view();
  assert.deepEqual(report.notices, []);
  assert.equal(fake.agentModel("build"), "openai/gpt-6-luna");
  assert.equal(fake.streams.length, 2);
  await eventually(
    () => fake.emitted.length === 2,
    "the TUI was not told that the problem went away",
  );
  assert.deepEqual(fake.emitted[1], { name: "changed", data: { notices: [] } });

  // Watching again, a later change is picked up without the dialog.
  await writeFile(configFile, plain("anthropic/claude-haiku"));
  fake.stream.push({ type: "config.updated" });
  await eventually(
    () => fake.agentModel("build") === "anthropic/claude-haiku",
    "the change was not applied after watching resumed",
  );
});

test("the TUI is told about problems only when they change, and a failed notification is logged", async (t) => {
  const { fake, configFile, view, warnings } = await start(t, {
    environment: { OPENCODE_MODEL_PROFILE: "home" },
  });
  await eventually(() => fake.emitted.length === 1, "no first notification");
  // Rebuilding the agents with the same problem does not announce it again.
  await fake.context().agent.reload();
  fake.current();
  await pause();
  assert.equal(fake.emitted.length, 1);

  fake.emitFailure = "no client";
  await writeFile(configFile, plain("openai/gpt-6-luna"));
  await view();
  const failed =
    "model-profiles: Could not tell the TUI about new problems (no client); /model-config still lists them.";
  await eventually(
    () => warnings().includes(failed),
    "the failed notification was not logged",
  );
  assert.equal(fake.emitted.length, 1);

  // What the TUI was not told is sent at the next announcement, here the next rebuild of the agents.
  fake.emitFailure = undefined;
  await fake.context().agent.reload();
  fake.current();
  await eventually(
    () => fake.emitted.length === 2,
    "the notification was not sent again",
  );
  assert.deepEqual(fake.emitted[1], {
    name: "changed",
    data: {
      notices: [
        'Profile "home" from OPENCODE_MODEL_PROFILE is not defined in models.jsonc; using defaults only.',
      ],
    },
  });
  assert.equal(warnings().filter((line) => line === failed).length, 1);
});

test("a pick is saved for the worktree and applied at once", async (t) => {
  const { fake, select, view } = await start(t);
  const result = await select({ profile: "home" });
  assert.equal(result.error, undefined);
  assert.equal(result.view.report.profile, "home");
  assert.equal(result.view.report.profileSource, "saved");
  assert.deepEqual(result.view.saved, { profile: "home" });
  assert.equal(fake.reloads, 1);
  assert.equal(fake.agentModel("build"), undefined);
  assert.equal(result.view.report.notices.length, 1);
  assert.deepEqual(await readSavedSelection(result.view.report.selectionFile), {
    profile: "home",
  });

  // "Defaults only" is a pick too.
  const defaults = await select({ profile: null });
  assert.equal(defaults.view.report.profile, null);
  assert.deepEqual(defaults.view.saved, { profile: null });
  assert.equal(fake.agentModel("build"), "openai/gpt-6-luna");

  // Following defaultProfile again removes the saved pick.
  const followed = await select({ followDefaultProfile: true });
  assert.equal(followed.error, undefined);
  assert.equal(followed.view.saved, undefined);
  assert.equal(followed.view.report.profile, "work");
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");
  await assert.rejects(readFile(followed.view.report.selectionFile, "utf8"));
  assert.deepEqual((await view()).report, followed.view.report);
});

test("a pick moves the session it was made in when a profile put that session on its model", async (t) => {
  const { fake, select } = await start(t);
  const opus = { providerID: "anthropic", id: "claude-opus" };
  fake.sessions.set("ses_build", { agent: "build", model: opus });
  // OpenCode stores "no variant" either way.
  fake.sessions.set("ses_default", {
    agent: "build",
    model: { ...opus, variant: "default" },
  });
  fake.sessions.set("ses_plan", {
    agent: "plan",
    model: { providerID: "openai", id: "gpt-6", variant: "high" },
  });
  fake.sessions.set("ses_bare", { agent: "build" });

  const moved = await select({ profile: null, sessionID: "ses_build" });
  assert.deepEqual(moved.session, { switched: "openai/gpt-6-luna" });
  assert.deepEqual(fake.sessions.get("ses_build")?.model, {
    providerID: "openai",
    id: "gpt-6-luna",
  });
  assert.equal(fake.switches.length, 1);

  // The same pick again changes nothing, and neither does a ref both selections resolve alike.
  const again = await select({ profile: null, sessionID: "ses_build" });
  assert.deepEqual(again.session, { same: "openai/gpt-6-luna" });
  const plan = await select({ profile: "work", sessionID: "ses_plan" });
  assert.deepEqual(plan.session, { same: "openai/gpt-6#high" });
  assert.equal(fake.switches.length, 1);

  // "work" is applied again by now, so the session stored with the default variant is on its model.
  const variant = await select({ profile: null, sessionID: "ses_default" });
  assert.deepEqual(variant.session, { switched: "openai/gpt-6-luna" });
  assert.equal(fake.switches.length, 2);

  // A session without a model of its own runs on its agent's, so it follows without a switch.
  const bare = await select({ profile: "work", sessionID: "ses_bare" });
  assert.deepEqual(bare.session, { switched: "anthropic/claude-opus" });
  assert.equal(fake.sessions.get("ses_bare")?.model, undefined);
  assert.equal(fake.switches.length, 2);

  // Without a session, the answer says nothing about one.
  const none = await select({ profile: null });
  assert.equal(none.session, undefined);
  assert.equal(Object.hasOwn(none, "session"), false);
});

test("a pick made in a second session moves it too, though the profile is already the current one", async (t) => {
  const { fake, select } = await start(t);
  const opus = { providerID: "anthropic", id: "claude-opus" };
  const luna = { providerID: "openai", id: "gpt-6-luna" };
  fake.sessions.set("ses_a", { agent: "build", model: opus });
  fake.sessions.set("ses_b", { agent: "build", model: opus });

  const first = await select({ profile: null, sessionID: "ses_a" });
  assert.deepEqual(first.session, { switched: "openai/gpt-6-luna" });
  assert.deepEqual(fake.sessions.get("ses_b")?.model, opus);

  const second = await select({ profile: null, sessionID: "ses_b" });
  assert.deepEqual(second.session, { switched: "openai/gpt-6-luna" });
  assert.deepEqual(fake.sessions.get("ses_b")?.model, luna);
  assert.equal(fake.switches.length, 2);
});

test("a session follows a pick after models.jsonc changed the model its profile gave it", async (t) => {
  const { fake, configFile, select, view } = await start(t);
  fake.sessions.set("ses_build", {
    agent: "build",
    model: { providerID: "anthropic", id: "claude-opus" },
  });
  // No profile names the session's model any more, but this server applied it to the agent.
  await writeFile(
    configFile,
    models.replace("anthropic/claude-opus", "openai/gpt-6"),
  );
  await view();
  assert.equal(fake.agentModel("build"), "openai/gpt-6");

  const moved = await select({ profile: "work", sessionID: "ses_build" });
  assert.deepEqual(moved.session, { switched: "openai/gpt-6" });
  assert.deepEqual(fake.sessions.get("ses_build")?.model, {
    providerID: "openai",
    id: "gpt-6",
  });
});

test("a session on a model another profile or the defaults give its agent's ref follows a pick", async (t) => {
  // A server that has only ever applied "work": what earlier servers applied is known from models.jsonc alone.
  const { fake, select } = await start(t, {
    models: models.replace(
      '"home": { "coding": "local/qwen" }',
      '"home": { "coding": "local/qwen" }, "fast": { "coding": "openai/gpt-6#turbo" }',
    ),
  });
  fake.sessions.set("ses_defaults", {
    agent: "build",
    model: { providerID: "openai", id: "gpt-6-luna" },
  });
  // "fast" asks for a variant the model does not offer, so it was applied without one.
  fake.sessions.set("ses_fast", {
    agent: "build",
    model: { providerID: "openai", id: "gpt-6" },
  });
  for (const sessionID of ["ses_defaults", "ses_fast"]) {
    const moved = await select({ profile: "work", sessionID });
    assert.deepEqual(moved.session, { switched: "anthropic/claude-opus" });
  }
  assert.equal(fake.switches.length, 2);
});

test("a pick leaves a session on a model no profile gives its agent, and says nothing of one whose agent it gives no model", async (t) => {
  const { fake, select } = await start(t);
  const chosen = { providerID: "openai", id: "gpt-6", variant: "low" };
  const haiku = { providerID: "anthropic", id: "claude-haiku" };
  fake.sessions.set("ses_chosen", { agent: "build", model: chosen });
  // Another ref's model is no profile's choice for this agent.
  fake.sessions.set("ses_other_ref", { agent: "build", model: haiku });
  fake.sessions.set("ses_build", {
    agent: "build",
    model: { providerID: "anthropic", id: "claude-opus" },
  });
  fake.sessions.set("ses_general", {
    agent: "general",
    model: { providerID: "openai", id: "gpt-6-luna" },
  });
  fake.sessions.set("ses_unknown", {});

  const kept = await select({ profile: null, sessionID: "ses_chosen" });
  assert.deepEqual(kept.session, { kept: "openai/gpt-6#low", agent: "build" });
  assert.deepEqual(fake.sessions.get("ses_chosen")?.model, chosen);
  const other = await select({ profile: null, sessionID: "ses_other_ref" });
  assert.deepEqual(other.session, {
    kept: "anthropic/claude-haiku",
    agent: "build",
  });

  // An agent without a ref, and a session OpenCode stored no agent for, are not this plugin's to move.
  const general = await select({ profile: "work", sessionID: "ses_general" });
  assert.equal(general.session, undefined);
  const unknown = await select({ profile: null, sessionID: "ses_unknown" });
  assert.equal(unknown.session, undefined);

  // "home" asks for a model OpenCode does not offer, so build gets none and the sessions stay where they were,
  // with nothing to say about them.
  await select({ profile: "work" });
  const unavailable = await select({ profile: "home", sessionID: "ses_build" });
  assert.equal(Object.hasOwn(unavailable, "session"), false);
  const still = await select({ profile: "home", sessionID: "ses_chosen" });
  assert.equal(Object.hasOwn(still, "session"), false);
  assert.deepEqual(fake.switches, []);

  // Coming back from it, the session is still on a model a profile gave it, so it follows.
  const back = await select({ profile: null, sessionID: "ses_build" });
  assert.deepEqual(back.session, { switched: "openai/gpt-6-luna" });
  assert.equal(fake.switches.length, 1);
});

test("the models remembered for an agent are bounded, and so are the agents", async (t) => {
  const crowd = Array.from({ length: rememberedAgents + 2 }, (_, index) =>
    agent(`a${index}`, { modelRef: "coding" }),
  );
  const { fake, configFile, select, view } = await start(t, {
    models: plain("fixture/m0"),
    agents: crowd,
    // OpenCode lists no models, so every ref applies.
    offered: [],
  });
  const last = `a${rememberedAgents + 1}`;
  for (let index = 1; index <= rememberedModels; index += 1) {
    await writeFile(configFile, plain(`fixture/m${index}`));
    await view();
  }
  assert.equal(fake.agentModel(last), `fixture/m${rememberedModels}`);
  await writeFile(configFile, plain("fixture/latest"));
  // The oldest models have dropped out, so a session on one reads as someone's choice; a newer one is remembered.
  fake.sessions.set("ses_oldest", {
    agent: last,
    model: { providerID: "fixture", id: "m0" },
  });
  fake.sessions.set("ses_newer", {
    agent: last,
    model: { providerID: "fixture", id: "m2" },
  });
  // More agents than are remembered: the first ones' models are forgotten.
  fake.sessions.set("ses_first_agent", {
    agent: "a0",
    model: { providerID: "fixture", id: `m${rememberedModels}` },
  });
  const oldest = await select({ profile: null, sessionID: "ses_oldest" });
  assert.deepEqual(oldest.session, { kept: "fixture/m0", agent: last });
  const newer = await select({ profile: null, sessionID: "ses_newer" });
  assert.deepEqual(newer.session, { switched: "fixture/latest" });
  const first = await select({ profile: null, sessionID: "ses_first_agent" });
  assert.deepEqual(first.session, {
    kept: `fixture/m${rememberedModels}`,
    agent: "a0",
  });
});

test("a pick says nothing of a session whose built-in keeps its own model, and the model a builtins entry gave it before the config was added is not remembered", async (t) => {
  const { fake, select, view } = await start(t, {
    models: models.replace(
      '"builtins": { "title": "support", "explore": "support" }',
      '"builtins": { "title": "support", "explore": "support", "build": "support" }',
    ),
    agents: [
      agent("build", { model: "openai/gpt-6" }),
      agent("plan", { modelRef: "reasoning" }),
      agent("title"),
      agent("explore"),
    ],
    activate: false,
  });
  // A build before OpenCode adds its config: build has no model of its own yet, so its builtins entry applies.
  assert.equal(fake.agentModel("build"), "anthropic/claude-haiku");
  fake.activate();
  await view();
  assert.equal(fake.agentModel("build"), "openai/gpt-6");

  const own = { providerID: "openai", id: "gpt-6" };
  fake.sessions.set("ses_own", { agent: "build", model: own });
  const kept = await select({ profile: null, sessionID: "ses_own" });
  assert.equal(Object.hasOwn(kept, "session"), false);
  assert.deepEqual(fake.sessions.get("ses_own")?.model, own);

  // Once build has a ref, a session on the model the early build gave it is not on a model a profile gave it.
  fake.agents[0] = agent("build", { modelRef: "coding" });
  fake.agentsChanged();
  // "Defaults only" is the pick saved above.
  await eventually(
    () => fake.agentModel("build") === "openai/gpt-6-luna",
    "build did not get its ref's model",
  );
  const haiku = { providerID: "anthropic", id: "claude-haiku" };
  fake.sessions.set("ses_early", { agent: "build", model: haiku });
  const early = await select({ profile: "work", sessionID: "ses_early" });
  assert.deepEqual(early.session, {
    kept: "anthropic/claude-haiku",
    agent: "build",
  });
  assert.deepEqual(fake.switches, []);
});

test("while the profile variable decides the profile, a pick moves no session", async (t) => {
  const { fake, select } = await start(t, {
    environment: { OPENCODE_MODEL_PROFILE: "work" },
    offered: [...offered, model("local/qwen")],
  });
  // The session is on the model "home" gives build, so a pick would otherwise move it.
  const qwen = { providerID: "local", id: "qwen" };
  fake.sessions.set("ses_build", { agent: "build", model: qwen });
  const result = await select({ profile: "home", sessionID: "ses_build" });
  assert.equal(result.view.report.environmentProfile, "work");
  assert.equal(result.view.report.profile, "work");
  assert.equal(Object.hasOwn(result, "session"), false);
  assert.deepEqual(fake.sessions.get("ses_build")?.model, qwen);
  assert.deepEqual(fake.switches, []);
});

test("a session that cannot be read or switched is answered with the reason, and the pick still applies", async (t) => {
  const { fake, select } = await start(t);
  const missing = await select({ profile: null, sessionID: "ses_gone" });
  assert.deepEqual(missing.session, { failed: "Session not found: ses_gone" });
  assert.equal(missing.view.report.profile, null);
  assert.equal(fake.agentModel("build"), "openai/gpt-6-luna");

  fake.sessions.set("ses_build", {
    agent: "build",
    model: { providerID: "openai", id: "gpt-6-luna" },
  });
  fake.switchFailure = "session is locked";
  const refused = await select({ profile: "work", sessionID: "ses_build" });
  assert.deepEqual(refused.session, { failed: "session is locked" });
  assert.equal(refused.error, undefined);
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");

  // A pick that is not applied yet moves nothing.
  fake.switchFailure = undefined;
  fake.reloadFailure = "agents are busy";
  const pending = await select({ profile: null, sessionID: "ses_build" });
  assert.equal(pending.notApplied, "agents are busy");
  assert.equal(pending.session, undefined);
  assert.deepEqual(fake.switches, []);
});

test("a pick saved before the server started is used", async (t) => {
  const project = await temporaryProject(t, models);
  t.mock.method(console, "warn", () => undefined);
  const fake = new FakeServer(project.directory);
  fake.builtIn = ["build"];
  fake.agents = [agent("build", { modelRef: "coding" })];
  fake.models = [...offered, model("local/qwen")];
  const plugin = createServerPlugin(host, {
    watchRetryDelay: 1,
    startupCheckDelay: 60_000,
    environment: project.environment,
  });
  const first = await plugin.setup(fake.context());
  fake.activate();
  const { report } = (await fake.handlers.view({})) as ModelConfigView;
  await saveSelection(report.selectionFile, report.worktree, "home");
  if (typeof first === "function") {
    await first();
  }

  const restarted = new FakeServer(project.directory);
  restarted.builtIn = fake.builtIn;
  restarted.agents = fake.agents;
  restarted.models = fake.models;
  const second = await plugin.setup(restarted.context());
  t.after(async () => {
    if (typeof second === "function") {
      await second();
    }
  });
  restarted.activate();
  await restarted.handlers.view({});
  assert.equal(restarted.agentModel("build"), "local/qwen");
});

test("a pick whose reload OpenCode refuses is saved and answered as not applied yet", async (t) => {
  const { fake, select, view } = await start(t);
  fake.reloadFailure = "agents are busy";
  const refused = await select({ profile: "home" });
  assert.equal(refused.error, undefined);
  assert.equal(refused.notApplied, "agents are busy");
  assert.deepEqual(refused.view.saved, { profile: "home" });
  assert.equal(refused.view.report.profile, "work");
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");

  fake.reloadFailure = undefined;
  assert.equal((await view()).report.profile, "home");
  const again = await select({ profile: "home" });
  assert.equal(again.notApplied, undefined);
});

test("a pick that cannot be saved or read is answered with the reason and changes nothing", async (t) => {
  const { fake, select, environment } = await start(t);
  for (const input of [{}, { profile: "" }, { profile: 3 }, undefined]) {
    const unread = await select(input);
    assert.equal(unread.error, "The pick names no profile.");
    assert.equal(unread.view.report.profile, "work");
  }
  // The state directory cannot be created where a file already is.
  await rm(environment.XDG_STATE_HOME!, { recursive: true, force: true });
  await writeFile(environment.XDG_STATE_HOME!, "");
  const failed = await select({ profile: "home" });
  assert.equal(typeof failed.error, "string");
  assert.notEqual(failed.error, "");
  assert.equal(failed.view.report.profile, "work");
  assert.equal(failed.view.saved, undefined);
  assert.equal(fake.reloads, 0);
  assert.equal(fake.agentModel("build"), "anthropic/claude-opus");
});

test("after the plugin is disposed it stops watching, refreshing and announcing", async (t) => {
  const { fake, configFile, stop, view } = await start(t);
  const stream = fake.stream;
  await stop();
  assert.equal(stream.aborted, true);
  await pause();
  assert.equal(fake.streams.length, 1);
  await writeFile(configFile, plain("openai/gpt-6-luna"));
  await view();
  assert.equal(fake.reloads, 0);
  assert.equal(fake.streams.length, 1);
  assert.deepEqual(fake.emitted, []);
});

test("the model list is read whether OpenCode answers with the models or wraps them", () => {
  const listed = [
    model("openai/gpt-6", ["high"]),
    { providerID: "openai" },
    "openai/gpt-6-luna",
  ];
  for (const answer of [listed, { data: listed }]) {
    const available = readAvailableModels(answer);
    assert.deepEqual(
      [...(available ?? [])],
      [["openai/gpt-6", new Set(["high"])]],
    );
  }
  // Nothing listed means availability is unknown, not that every model is missing.
  for (const answer of [[], { data: [] }, undefined, null, "models"]) {
    assert.equal(readAvailableModels(answer), undefined);
  }
});
