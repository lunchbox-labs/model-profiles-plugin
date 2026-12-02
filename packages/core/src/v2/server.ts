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
  modelProfilesRpc,
  readSelectInput,
} from "./rpc.ts";

type Context = Plugin.Context;
type AgentEditor = Parameters<Parameters<Context["agent"]["transform"]>[0]>[0];
type EditedAgent = ReturnType<AgentEditor["list"]>[number];

const logPrefix = "model-profiles:";

/** Failed event subscriptions in a row before the plugin stops watching, so a broken stream is not retried forever. */
export const watchAttemptLimit = 3;

/** What the plugin takes from the process it runs in; tests supply their own. */
export interface ServerRuntime {
  /** How long to wait before subscribing to the host's events again after the stream fails or ends. */
  watchRetryDelay: number;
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

interface Applied {
  report: ModelProfilesReport;
  settings: ReadonlyMap<string, RefSettings>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
    let available = await listAvailable(undefined);
    /** What the agents were last reloaded for; undefined when that reload failed. */
    let appliedSignature: string | undefined = inputsSignature(
      inputs,
      available,
    );
    let applied = nothingApplied(inputs);
    /** Set once the event stream has failed too often to keep subscribing; `view` clears it. */
    let watchStopped = false;
    let disposed = false;
    /** The problems last logged and last sent to the TUI. Starting without any is not news. */
    let logged = JSON.stringify([]);
    let told = logged;
    /** Set once the RPC contract is registered: where the TUI hears about problems. */
    const report: { toTui?: (notices: string[]) => Promise<void> } = {};

    const currentNotices = (): string[] => [
      ...applied.report.notices,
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
      if (disposed) {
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
      } catch (error) {
        if (told === key) {
          told = previous;
        }
        warn(
          `Could not tell the TUI about new problems (${errorText(error)}); /model-config still lists them.`,
        );
      }
    };

    /** Makes the host rebuild its agents now, so `applied` is what the current inputs give. */
    const settle = async (): Promise<void> => {
      try {
        await context.agent.list();
      } catch (error) {
        warn(`Could not read ${host.name}'s agents (${errorText(error)}).`);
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

    let refreshing: Promise<void> | undefined;
    let refreshRequested = false;
    /** Reads the inputs again and reloads the agents when they changed. Requests made meanwhile share one more pass. */
    const refresh = (): Promise<void> => {
      refreshRequested = true;
      refreshing ??= (async () => {
        try {
          while (refreshRequested && !disposed) {
            refreshRequested = false;
            try {
              await refreshOnce();
            } catch (error) {
              warn(
                `Could not refresh model refs (${errorText(error)}); the last ones stay applied.`,
              );
            }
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

    for (const kind of ["context", "compaction", "generate"] as const) {
      await context.session.hook(kind, (event) => {
        try {
          applyRefSettings(applied.settings.get(event.agent), event);
        } catch {
          // The request keeps the settings the host built.
        }
      });
    }
    await context.session.hook("title", (event) => {
      try {
        applyRefSettings(applied.settings.get("title"), event);
      } catch {
        // The request keeps the settings the host built.
      }
    });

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
            types: ["model.updated", "config.updated"],
            signal: watch.signal,
          })) {
            failures = 0;
            if (sameLocation(context.location, event.location)) {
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
      });
    };

    const registration = await context.rpc.register(modelProfilesRpc, {
      view: async () => {
        if (watchStopped && !disposed) {
          startWatching();
        }
        await refresh();
        await settle();
        return view();
      },
      select: async (input): Promise<SelectResult> => {
        const choice = readSelectInput(input);
        if (choice === undefined) {
          return { view: view(), error: "The pick names no profile." };
        }
        try {
          await (choice.kind === "save"
            ? saveSelection(inputs.selectionFile, worktree, choice.profile)
            : clearSelection(inputs.selectionFile));
        } catch (error) {
          return { view: view(), error: errorText(error) };
        }
        await refresh();
        await settle();
        return { view: view() };
      },
    });
    report.toTui = (notices) =>
      registration.events.emit("changed", { notices });
    // Registered last, so the first build already has somewhere to report to.
    await context.agent.transform((editor) => {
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
    });
    startWatching();

    return () => {
      disposed = true;
      watch.abort();
    };
  };
  return { id: "model-profiles", setup };
}
