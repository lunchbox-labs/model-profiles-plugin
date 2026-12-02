import type { Plugin } from "@opencode/plugin";
import {
  type ProfileInputs,
  loadProfileInputs,
  modelsFilePath,
  resolveLoadedProfiles,
} from "../apply.ts";
import type { Host } from "../host.ts";
import { isRecord, ownValue } from "../models-file.ts";
import type { ModelProfilesReport } from "../report.ts";
import { mergeOptions } from "../resolution.ts";
import { clearSelection, saveSelection, worktreeRoot } from "../selection.ts";
import {
  type ModelConfigView,
  type SelectResult,
  type SessionOutcome,
  modelProfilesRpc,
  readSelectInput,
  readSelectSession,
} from "./rpc.ts";

type Context = Plugin.Context;
type AgentEditor = Parameters<Parameters<Context["agent"]["transform"]>[0]>[0];
type EditedAgent = ReturnType<AgentEditor["list"]>[number];
type Registration = Awaited<ReturnType<Context["agent"]["transform"]>>;

const logPrefix = "model-profiles:";

/** Failed event subscriptions in a row before the plugin stops watching, so a broken stream is not retried forever. */
export const watchAttemptLimit = 3;

/**
 * How often the agent transform is moved behind whatever changed the agents after it, within `placementWindow`
 * milliseconds. Two plugins that both insist on running last would otherwise keep rebuilding the agents.
 */
export const placementAttempts = 3;
export const placementWindow = 10_000;

/** What the plugin takes from the process it runs in; tests supply their own. */
export interface ServerRuntime {
  /** How long to wait before subscribing to the host's events again after the stream fails or ends. */
  watchRetryDelay: number;
  /**
   * How long after setup the first check runs when no event asked for one sooner, in milliseconds; 500 by default.
   * The host's events announce the end of activation, but a subscription that opens late misses them.
   */
  startupCheckDelay?: number;
  /** The clock the limit on moves is counted with. */
  now?: () => number;
  /** The server's environment: the profile variable and the directories models.jsonc and the saved picks live in. */
  environment: NodeJS.ProcessEnv;
}

/** Each model the host offers and its variants, keyed "provider/model". */
export type AvailableModels = ReadonlyMap<string, ReadonlySet<string>>;

/** A ref's settings for the requests an agent sends to the ref's model. */
interface RefSettings {
  model: string;
  temperature?: number;
  topP?: number;
  options?: Record<string, unknown>;
}

/** What a pass of the transform left behind, for checking that nothing changed the agents after it. */
interface Placed {
  /** Every agent the pass saw. */
  seen: ReadonlySet<string>;
  /** The model the pass set on each agent it gave one, as `modelKey` writes it. */
  models: ReadonlyMap<string, string>;
  /** The built-ins models.jsonc names. */
  builtins: readonly string[];
  /** Set when the pass could not run, so it says nothing about placement. */
  failed: boolean;
}

/** A model as the host names one for an agent or a session. */
interface ModelChoice {
  providerID: string;
  id: string;
  variant?: string | undefined;
}

interface Applied {
  report: ModelProfilesReport;
  settings: ReadonlyMap<string, RefSettings>;
  /** The model each agent got from its ref. */
  models: ReadonlyMap<string, ModelChoice>;
  placed: Placed;
}

/** Whether two models are the same choice. The host stores "no variant" either way, so `default` equals none. */
function sameChoice(left: ModelChoice, right: ModelChoice): boolean {
  const variant = (model: ModelChoice) =>
    model.variant === undefined || model.variant === "default"
      ? null
      : model.variant;
  return (
    left.providerID === right.providerID &&
    left.id === right.id &&
    variant(left) === variant(right)
  );
}

function choiceLabel(model: ModelChoice): string {
  return `${model.providerID}/${model.id}${model.variant === undefined || model.variant === "default" ? "" : `#${model.variant}`}`;
}

function modelKey(model: ModelChoice): string {
  return JSON.stringify([model.providerID, model.id, model.variant ?? null]);
}

interface ListedAgent {
  id: string;
  model: string | undefined;
  declaresRef: boolean;
}

/** The agents the host lists, with what the placement check compares. */
export function readListedAgents(listed: unknown): ListedAgent[] {
  const agents: unknown = isRecord(listed) ? listed.data : listed;
  if (!Array.isArray(agents)) {
    return [];
  }
  return (agents as unknown[]).flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string") {
      return [];
    }
    const { model, request } = entry;
    const body = isRecord(request) ? request.body : undefined;
    return [
      {
        id: entry.id,
        model:
          isRecord(model) &&
          typeof model.providerID === "string" &&
          typeof model.id === "string"
            ? modelKey({
                providerID: model.providerID,
                id: model.id,
                variant:
                  typeof model.variant === "string" ? model.variant : undefined,
              })
            : undefined,
        declaresRef: isRecord(body) && Object.hasOwn(body, "modelRef"),
      },
    ];
  });
}

/**
 * The agents something changed after the transform's last pass: one that still declares a `modelRef`, a built-in
 * models.jsonc names that the pass never saw, and one whose model is no longer the one the pass set. The host's own
 * config is the usual cause, since it registers its agents after every plugin's setup.
 */
export function misplacedAgents(
  listed: readonly ListedAgent[],
  placed: Placed,
): string[] {
  const names = new Set<string>();
  const models = new Map(listed.map((agent) => [agent.id, agent.model]));
  for (const agent of listed) {
    if (
      agent.declaresRef ||
      (!placed.seen.has(agent.id) && placed.builtins.includes(agent.id))
    ) {
      names.add(agent.id);
    }
  }
  for (const [id, model] of placed.models) {
    if (models.get(id) !== model) {
      names.add(id);
    }
  }
  return [...names];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Writes to the server process's standard error. That is visible where the server runs in the foreground; the
 * host's background service discards it, so nothing a user must see is only written here: every current problem is
 * also in the `view` the TUI part reads.
 */
function warn(message: string): void {
  console.warn(`${logPrefix} ${message}`);
}

/**
 * The models the host offers, or undefined while it lists none: providers connect after the plugin starts, and until
 * one has there is nothing to check a ref against.
 */
export function readAvailableModels(
  listed: unknown,
): AvailableModels | undefined {
  const models: unknown = isRecord(listed) ? listed.data : listed;
  if (!Array.isArray(models)) {
    return undefined;
  }
  const available = new Map<string, ReadonlySet<string>>();
  for (const model of models as unknown[]) {
    if (
      !isRecord(model) ||
      typeof model.providerID !== "string" ||
      typeof model.id !== "string"
    ) {
      continue;
    }
    const variants = Array.isArray(model.variants)
      ? (model.variants as unknown[]).flatMap((variant) =>
          isRecord(variant) && typeof variant.id === "string"
            ? [variant.id]
            : [],
        )
      : [];
    available.set(`${model.providerID}/${model.id}`, new Set(variants));
  }
  return available.size === 0 ? undefined : available;
}

function availabilitySignature(
  available: AvailableModels | undefined,
): unknown {
  return available === undefined
    ? null
    : [...available]
        .map(([model, variants]) => [model, [...variants].sort()] as const)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

function inputsSignature(
  inputs: ProfileInputs,
  available: AvailableModels | undefined,
): string {
  return JSON.stringify([
    inputs.loaded,
    inputs.saved.profile === undefined ? [] : [inputs.saved.profile],
    inputs.saved.notice ?? null,
    inputs.environmentProfile ?? null,
    availabilitySignature(available),
  ]);
}

/**
 * The host moves a V1 agent entry's unknown keys, `modelRef` among them, into the agent's request body, which is
 * also where a V2 entry declares it. It is taken out before the host builds the agent, so it never reaches a
 * provider.
 */
function takeModelRef(
  editor: AgentEditor,
  agent: EditedAgent,
): { declared: unknown } | undefined {
  const body: Record<string, unknown> = agent.request.body;
  if (!Object.hasOwn(body, "modelRef")) {
    return undefined;
  }
  const declared = body.modelRef;
  editor.update(agent.id, (edited) => {
    delete edited.request.body.modelRef;
  });
  return { declared };
}

function setModel(
  agent: EditedAgent,
  model: string,
  variant: string | undefined,
): void {
  const separator = model.indexOf("/");
  const ref = {
    providerID: model.slice(0, separator),
    id: model.slice(separator + 1),
    ...(variant === undefined ? {} : { variant }),
  };
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The host brands its ID strings, and a brand has no runtime form to build without importing the host.
  agent.model = ref as NonNullable<EditedAgent["model"]>;
}

/**
 * Resolves each agent's ref and sets its model, from inputs read beforehand: a transform is synchronous and the host
 * replays it whenever it rebuilds its agents.
 */
export function applyRefs(
  host: Host,
  editor: AgentEditor,
  inputs: ProfileInputs,
  available: AvailableModels | undefined,
): Applied {
  const records: Record<string, unknown> = {};
  for (const agent of editor.list()) {
    const modelRef = takeModelRef(editor, agent);
    records[agent.id] = {
      ...(agent.model === undefined
        ? {}
        : {
            model: `${agent.model.providerID}/${agent.model.id}`,
            ...(agent.model.variant === undefined
              ? {}
              : { variant: agent.model.variant }),
          }),
      ...(modelRef === undefined ? {} : { modelRef: modelRef.declared }),
    };
  }
  // A built-in the host does not run here, such as a disabled one, is not created for its `builtins` entry.
  const { builtins } = inputs.loaded.document;
  const absent = Object.keys(builtins).filter(
    (name) => !Object.hasOwn(records, name),
  );
  const config: Record<string, unknown> = { agent: records };
  const resolved = resolveLoadedProfiles(
    host,
    config,
    {
      ...inputs,
      loaded: {
        ...inputs.loaded,
        document: {
          ...inputs.loaded.document,
          builtins: Object.fromEntries(
            Object.entries(builtins).filter(([name]) =>
              Object.hasOwn(records, name),
            ),
          ),
        },
      },
    },
    available === undefined ? undefined : new Set(available.keys()),
  );
  const resolvedAgents = isRecord(config.agent) ? config.agent : {};
  const settings = new Map<string, RefSettings>();
  const placedModels = new Map<string, string>();
  const models = new Map<string, ModelChoice>();
  const withoutVariant = new Map<
    string,
    { ref: string; variant: string; model: string; agents: string[] }
  >();
  for (const assignment of resolved.assignments) {
    if (!assignment.applied) {
      continue;
    }
    const offered = available?.get(assignment.model);
    const offersVariant =
      assignment.variant === undefined ||
      assignment.variant === "default" ||
      offered === undefined ||
      offered.has(assignment.variant);
    if (!offersVariant && assignment.variant !== undefined) {
      const key = JSON.stringify([assignment.ref, assignment.model]);
      const entry = withoutVariant.get(key) ?? {
        ref: assignment.ref,
        variant: assignment.variant,
        model: assignment.model,
        agents: [],
      };
      entry.agents.push(assignment.agent);
      withoutVariant.set(key, entry);
    }
    editor.update(assignment.agent, (edited) => {
      setModel(
        edited,
        assignment.model,
        offersVariant ? assignment.variant : undefined,
      );
      if (edited.model !== undefined) {
        placedModels.set(assignment.agent, modelKey(edited.model));
        models.set(assignment.agent, {
          providerID: edited.model.providerID,
          id: edited.model.id,
          ...(edited.model.variant === undefined
            ? {}
            : { variant: edited.model.variant }),
        });
      }
    });
    const resolvedAgent = ownValue(resolvedAgents, assignment.agent);
    const options = isRecord(resolvedAgent) ? resolvedAgent.options : undefined;
    settings.set(assignment.agent, {
      model: assignment.model,
      ...(assignment.temperature === undefined
        ? {}
        : { temperature: assignment.temperature }),
      ...(assignment.top_p === undefined ? {} : { topP: assignment.top_p }),
      ...(isRecord(options) && Object.keys(options).length > 0
        ? { options }
        : {}),
    });
  }
  const loaded = inputs.loaded.status === "loaded";
  return {
    report: {
      ...resolved.report,
      notices: [
        ...resolved.report.notices,
        ...(loaded
          ? absent.map(
              (name) =>
                `builtins.${name} is ignored: ${host.name} has no ${name} agent in this project.`,
            )
          : []),
        ...[...withoutVariant.values()].map(
          ({ ref, variant, model, agents }) =>
            `Ref "${ref}" asks for variant "${variant}", which ${model} does not offer; ${agents.join(", ")} ${agents.length === 1 ? "uses" : "use"} the model's default variant.`,
        ),
      ],
    },
    settings,
    models,
    placed: {
      seen: new Set(Object.keys(records)),
      models: placedModels,
      builtins: loaded ? Object.keys(builtins) : [],
      failed: false,
    },
  };
}

function nothingApplied(
  inputs: ProfileInputs,
  notices: string[] = [],
): Applied {
  return {
    report: {
      version: 1,
      configFile: inputs.configFile,
      selectionFile: inputs.selectionFile,
      worktree: inputs.worktree,
      profiles: [],
      profile: null,
      profileSource: "none",
      refs: [],
      notices,
    },
    settings: new Map(),
    models: new Map(),
    placed: { seen: new Set(), models: new Map(), builtins: [], failed: true },
  };
}

/** A request's model and the settings the host will send with it, as the session hooks see them. */
interface RequestDraft {
  model: { providerID: string; id: string };
  options: Record<string, unknown>;
}

/**
 * Gives a request the ref's settings when it runs on the ref's model. A request the agent sends to another model,
 * such as one picked by hand, keeps the host's settings, since a ref's settings suit only its own model.
 */
export function applyRefSettings(
  settings: RefSettings | undefined,
  request: RequestDraft,
): void {
  if (settings?.model !== `${request.model.providerID}/${request.model.id}`) {
    return;
  }
  if (settings.temperature !== undefined) {
    request.options.temperature = settings.temperature;
  }
  if (settings.topP !== undefined) {
    request.options.topP = settings.topP;
  }
  for (const [key, value] of Object.entries(settings.options ?? {})) {
    const current = request.options[key];
    request.options[key] =
      isRecord(current) && isRecord(value)
        ? mergeOptions(current, value)
        : value;
  }
}

function sameLocation(
  own: { directory: string; workspaceID?: string },
  other: { directory: string; workspaceID?: string } | undefined,
): boolean {
  return (
    other === undefined ||
    (other.directory === own.directory && other.workspaceID === own.workspaceID)
  );
}

/**
 * The server plugin for a host on the OpenCode 2 plugin API: the root and `./server` export of its package. It never
 * throws from a transform, a hook or an RPC method, since the host turns a plugin off when one does.
 */
export function createServerPlugin(
  host: Host,
  runtime: ServerRuntime = {
    watchRetryDelay: 1_000,
    environment: process.env,
  },
): Plugin.Plugin {
  const { environment } = runtime;
  const now = runtime.now ?? Date.now;
  const setup = async (context: Context): Promise<Plugin.Cleanup> => {
    const worktree = worktreeRoot(
      context.location.project.directory,
      context.location.directory,
    );
    const configFile = modelsFilePath(host, context.options, environment);
    const listAvailable = async (
      previous: AvailableModels | undefined,
    ): Promise<AvailableModels | undefined> => {
      try {
        return readAvailableModels(await context.model.list());
      } catch (error) {
        warn(
          `Could not list ${host.name}'s models (${errorText(error)}); refs are checked against the last list.`,
        );
        return previous;
      }
    };

    const loadInputs = () =>
      loadProfileInputs(host, { configFile, worktree, environment });
    let inputs = await loadInputs();
    /**
     * Unknown until the first check: the host's own provider plugins register after this setup, so a list read here
     * could miss the providers its config defines.
     */
    let available: AvailableModels | undefined;
    /** What the agents were last reloaded for; undefined when that reload failed. */
    let appliedSignature: string | undefined = inputsSignature(
      inputs,
      available,
    );
    let applied = nothingApplied(inputs);
    /** Set once the event stream has failed too often to keep subscribing; `view` clears it. */
    let watchStopped = false;
    let disposed = false;
    /** False until the first check has run: what the transform saw before it says little about the config's agents. */
    let checked = false;
    /** The transform registration whose passes count; one that was moved does nothing until the host has removed it. */
    let active = 0;
    let registered = 0;
    let registration: Registration | undefined;
    /** When the transform was last moved, oldest first, within the current window. */
    let moves: number[] = [];
    /** The agents something still changes after the transform, once it is no longer moved. */
    let unplaced: string[] = [];
    /** Why the transform could not be registered again when it had to move. */
    let moveProblem: string | undefined;
    /** The problems last logged and last sent to the TUI. Starting without any is not news. */
    let logged = JSON.stringify([]);
    let told = logged;
    /** The problems the TUI could not be told about, once that failure is logged. */
    let untold: string | undefined;
    /** Set once the RPC contract is registered: where the TUI hears about problems. */
    const report: { toTui?: (notices: string[]) => Promise<void> } = {};

    const placementNotices = (): string[] => {
      if (moveProblem !== undefined) {
        return [
          `Model Profiles could not move behind ${host.name}'s own agent setup (${moveProblem}), so refs declared in agent definitions may not be applied; opening /model-config tries again.`,
        ];
      }
      return unplaced.length === 0
        ? []
        : [
            `Model refs may not be applied to ${unplaced.join(", ")}: something changes ${host.name}'s agents after Model Profiles, and moving behind it ${placementAttempts} times did not help. Opening /model-config checks again.`,
          ];
    };
    const currentNotices = (): string[] => [
      ...applied.report.notices,
      ...placementNotices(),
      ...(watchStopped
        ? [
            `Model Profiles stopped watching ${host.name} for model and config changes, so refs may be out of date; opening /model-config checks them and starts watching again.`,
          ]
        : []),
    ];

    /**
     * Logs the problems and tells the TUI when they change; the same problems are never announced twice in a row.
     * Problems the TUI could not be told about are sent again at the next announcement.
     */
    const announce = async (): Promise<void> => {
      const notices = currentNotices();
      const key = JSON.stringify(notices);
      if (disposed || !checked) {
        return;
      }
      if (key !== logged) {
        logged = key;
        for (const notice of notices) {
          warn(notice);
        }
      }
      if (key === told || report.toTui === undefined) {
        return;
      }
      const previous = told;
      told = key;
      try {
        await report.toTui(notices);
        untold = undefined;
      } catch (error) {
        if (told === key) {
          told = previous;
        }
        // The same problems are tried again at every announcement, and the failure is logged once for them.
        if (untold !== key) {
          untold = key;
          warn(
            `Could not tell the TUI about new problems (${errorText(error)}); /model-config still lists them.`,
          );
        }
      }
    };

    const transformFor =
      (id: number) =>
      (editor: AgentEditor): void => {
        if (id !== active) {
          return;
        }
        try {
          applied = applyRefs(host, editor, inputs, available);
        } catch (error) {
          applied = nothingApplied(inputs, [
            `Model refs were not applied (${errorText(error)}); agents keep ${host.name}'s models.`,
          ]);
          try {
            for (const agent of editor.list()) {
              takeModelRef(editor, agent);
            }
          } catch {
            // The agents stay as the host built them.
          }
        }
        queueMicrotask(() => {
          announce().catch(() => undefined);
        });
      };

    /**
     * Registers the transform again, which puts it behind every transform registered so far, and only then removes
     * the earlier registration, so there is always one that applies the refs. Answers whether it moved.
     */
    const moveLast = async (): Promise<boolean> => {
      const previous = { id: active, registration };
      registered += 1;
      active = registered;
      try {
        registration = await context.agent.transform(transformFor(active));
      } catch (error) {
        active = previous.id;
        moveProblem = errorText(error);
        try {
          // The registration that stays did nothing in a build made meanwhile.
          await context.agent.reload();
        } catch (reloadError) {
          warn(
            `Could not rebuild ${host.name}'s agents (${errorText(reloadError)}); refs apply at the next rebuild.`,
          );
        }
        return false;
      }
      moveProblem = undefined;
      try {
        await previous.registration?.dispose();
      } catch (error) {
        warn(
          `Could not remove the agent step that was moved (${errorText(error)}); it stays registered and does nothing.`,
        );
      }
      return true;
    };

    /**
     * Makes the host rebuild its agents, so `applied` is what the current inputs give, and checks that nothing
     * changed them after the transform. When something did, the transform moves behind it.
     */
    const verifyPlacement = async (): Promise<void> => {
      while (!disposed) {
        let listed: ReturnType<typeof readListedAgents>;
        try {
          listed = readListedAgents(await context.agent.list());
        } catch (error) {
          warn(`Could not read ${host.name}'s agents (${errorText(error)}).`);
          return;
        }
        const misplaced = applied.placed.failed
          ? []
          : misplacedAgents(listed, applied.placed);
        if (misplaced.length === 0) {
          unplaced = [];
          moveProblem = undefined;
          return;
        }
        const windowStart = now() - placementWindow;
        moves = moves.filter((moved) => moved > windowStart);
        if (moves.length >= placementAttempts) {
          unplaced = misplaced;
          return;
        }
        moves.push(now());
        if (!(await moveLast())) {
          return;
        }
      }
    };

    const refreshOnce = async (): Promise<void> => {
      const nextInputs = await loadInputs();
      const nextAvailable = await listAvailable(available);
      const signature = inputsSignature(nextInputs, nextAvailable);
      if (disposed || signature === appliedSignature) {
        return;
      }
      inputs = nextInputs;
      available = nextAvailable;
      appliedSignature = signature;
      try {
        await context.agent.reload();
      } catch (error) {
        // The next refresh asks for the reload again, whether or not anything else changed.
        appliedSignature = undefined;
        throw error;
      }
    };

    /** Why the last pass could not read or apply the inputs; a pick made meanwhile is saved but not applied. */
    let refreshProblem: string | undefined;
    let refreshing: Promise<void> | undefined;
    let refreshRequested = false;
    /**
     * One check: reads the inputs again, reloads the agents when they changed, verifies the transform's placement
     * and reports what changed. Requests made meanwhile share one more pass.
     */
    const refresh = (): Promise<void> => {
      refreshRequested = true;
      refreshing ??= (async () => {
        try {
          while (refreshRequested && !disposed) {
            refreshRequested = false;
            try {
              await refreshOnce();
              refreshProblem = undefined;
            } catch (error) {
              refreshProblem = errorText(error);
              warn(
                `Could not refresh model refs (${errorText(error)}); the last ones stay applied.`,
              );
            }
            await verifyPlacement();
            checked = true;
            await announce();
          }
        } finally {
          refreshing = undefined;
        }
      })();
      return refreshing;
    };
    /** `refresh` reports its own failures, so nothing is left to handle. */
    const refreshInBackground = (): void => {
      refresh().catch(() => undefined);
    };

    const view = (): ModelConfigView => ({
      report: { ...applied.report, notices: currentNotices() },
      ...(inputs.saved.profile === undefined
        ? {}
        : { saved: { profile: inputs.saved.profile } }),
      ...(inputs.loaded.document.defaultProfile === undefined
        ? {}
        : { defaultProfile: inputs.loaded.document.defaultProfile }),
    });

    /**
     * Moves the session a pick was made in onto the model the new selection gives its agent, when the session still
     * runs on the model the previous selection gave it. A session on any other model was put there by hand and
     * keeps it. Answers what happened, or nothing when the session's agent has no ref to follow.
     */
    const followPick = async (
      sessionID: string,
      before: ReadonlyMap<string, ModelChoice>,
    ): Promise<SessionOutcome | undefined> => {
      try {
        const session = await context.session.get({ sessionID });
        const stored = session.model;
        const previous =
          session.agent === undefined ? undefined : before.get(session.agent);
        const next =
          session.agent === undefined
            ? undefined
            : applied.models.get(session.agent);
        if (next === undefined) {
          return stored === undefined || previous === undefined
            ? undefined
            : { kept: choiceLabel(stored), chosen: false };
        }
        if (stored === undefined) {
          // A session without a model of its own runs on its agent's.
          return previous !== undefined && sameChoice(previous, next)
            ? { same: choiceLabel(next) }
            : { switched: choiceLabel(next) };
        }
        if (sameChoice(stored, next)) {
          return { same: choiceLabel(next) };
        }
        if (previous === undefined || !sameChoice(stored, previous)) {
          return { kept: choiceLabel(stored), chosen: previous !== undefined };
        }
        await context.session.switchModel({
          sessionID,
          model: {
            providerID: next.providerID,
            id: next.id,
            ...(next.variant === undefined ? {} : { variant: next.variant }),
          },
        });
        return { switched: choiceLabel(next) };
      } catch (error) {
        return { failed: errorText(error) };
      }
    };

    const watch = new AbortController();
    const stopped = (): boolean => watch.signal.aborted;
    /** Waits before the next subscription, or until the plugin is disposed. */
    const retryDelay = (): Promise<void> =>
      new Promise((resolve) => {
        const wait = new AbortController();
        const done = () => {
          wait.abort();
          resolve();
        };
        const timer = setTimeout(done, runtime.watchRetryDelay);
        wait.signal.addEventListener("abort", () => {
          clearTimeout(timer);
        });
        watch.signal.addEventListener("abort", done, {
          once: true,
          signal: wait.signal,
        });
      });
    /** Refreshes on the host's model and config changes until the stream has failed too often in a row. */
    const watchChanges = async (): Promise<void> => {
      let failures = 0;
      while (!stopped() && failures < watchAttemptLimit) {
        try {
          for await (const event of context.event.subscribe({
            types: [
              "model.updated",
              "config.updated",
              "agent.updated",
              "plugin.updated",
            ],
            signal: watch.signal,
          })) {
            failures = 0;
            if (sameLocation(context.location, event.location)) {
              if (event.type === "plugin.updated") {
                // A changed plugin set registers the host's transforms again, behind this one.
                moves = [];
              }
              refreshInBackground();
            }
          }
        } catch (error) {
          if (!stopped()) {
            warn(`${host.name}'s event stream failed (${errorText(error)}).`);
          }
        }
        if (stopped()) {
          return;
        }
        failures += 1;
        await retryDelay();
        // Changes made while the stream was down are picked up now.
        refreshInBackground();
      }
      if (!stopped()) {
        watchStopped = true;
        await announce();
      }
    };
    const startWatching = (): void => {
      watchStopped = false;
      watchChanges().catch((error: unknown) => {
        // Nothing in the loop is expected to throw; if it does, the plugin says it stopped watching.
        warn(`Stopped watching ${host.name}'s events (${errorText(error)}).`);
        watchStopped = true;
        announce().catch(() => undefined);
      });
    };

    // Registered before anything else: a TUI that opens /model-config while the plugin is still starting gets an
    // answer instead of "RPC is unavailable".
    const rpc = await context.rpc.register(modelProfilesRpc, {
      view: async () => {
        if (watchStopped && !disposed) {
          startWatching();
        }
        await refresh();
        return view();
      },
      select: async (input): Promise<SelectResult> => {
        const choice = readSelectInput(input);
        if (choice === undefined) {
          return { view: view(), error: "The pick names no profile." };
        }
        const before = applied.models;
        try {
          await (choice.kind === "save"
            ? saveSelection(inputs.selectionFile, worktree, choice.profile)
            : clearSelection(inputs.selectionFile));
        } catch (error) {
          return { view: view(), error: errorText(error) };
        }
        await refresh();
        if (refreshProblem !== undefined) {
          return { view: view(), notApplied: refreshProblem };
        }
        const sessionID = readSelectSession(input);
        const session =
          sessionID === undefined || disposed
            ? undefined
            : await followPick(sessionID, before);
        return {
          view: view(),
          ...(session === undefined ? {} : { session }),
        };
      },
    });
    report.toTui = (notices) => rpc.events.emit("changed", { notices });
    for (const kind of ["context", "generate"] as const) {
      await context.session.hook(kind, (event) => {
        try {
          applyRefSettings(applied.settings.get(event.agent), event);
        } catch {
          // The request keeps the settings the host built.
        }
      });
    }
    await context.session.hook("compaction", (event) => {
      try {
        // A compaction request names the session's agent, but runs on the compaction agent's model when that
        // agent has one. The settings of the ref that put the request on its model are the ones that fit.
        const compaction = applied.settings.get("compaction");
        applyRefSettings(
          compaction?.model === `${event.model.providerID}/${event.model.id}`
            ? compaction
            : applied.settings.get(event.agent),
          event,
        );
      } catch {
        // The request keeps the settings the host built.
      }
    });
    await context.session.hook("title", (event) => {
      try {
        applyRefSettings(applied.settings.get("title"), event);
      } catch {
        // The request keeps the settings the host built.
      }
    });

    // Watching starts before the transform is registered, so the events the host publishes when activation ends,
    // once its own config has registered behind this plugin, are not missed.
    startWatching();
    registered += 1;
    active = registered;
    registration = await context.agent.transform(transformFor(active));
    // A subscription that opened too late for those events still gets its first check.
    const startupCheck = setTimeout(
      refreshInBackground,
      runtime.startupCheckDelay ?? 500,
    );

    return () => {
      disposed = true;
      clearTimeout(startupCheck);
      watch.abort();
    };
  };
  return { id: "model-profiles", setup };
}
