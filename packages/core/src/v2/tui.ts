import type { Plugin } from "@opencode/plugin/tui";
import type { Host } from "../host.ts";
import {
  type ConnectedProvider,
  type ModelConfigChoice,
  type SelectOption,
  fallbackToastLines,
  modelConfigOptions,
  modelRefOptions,
  profileLabel,
  selectedChoice,
  selectedNotice,
} from "../model-config-view.ts";
import type { ModelProfilesReport } from "../report.ts";
import { processProfile } from "../selection.ts";
import {
  type ModelConfigView,
  type SessionOutcome,
  modelProfilesRpc,
  readChangedNotices,
  readModelConfigView,
  readSelectResult,
  selectInput,
} from "./rpc.ts";
import type { ValueView, ValueViewerLoader } from "./value-view.ts";

type Context = Plugin.Context;
type RefResolution = ModelProfilesReport["refs"][number];

const toastTitle = "Model Profiles";

/** Failed subscriptions to the server's problems in a row before the TUI stops trying until /model-config opens. */
export const subscribeAttemptLimit = 3;

/** What the TUI plugin takes from the process it runs in; tests supply their own. */
export interface TuiRuntime {
  /** How long to wait before subscribing to the server's problems again after the stream fails or ends. */
  subscribeRetryDelay: number;
  /**
   * How long a subscription must have stayed open for its end to count as the first one, in milliseconds; a minute
   * by default. A stream that ends when the server restarts now and then is not a subscription that keeps failing.
   */
  subscribeHealthyAfter?: number;
  /** The terminal's environment, whose profile variable is compared with the server's. */
  environment: NodeJS.ProcessEnv;
}

/** What the dialog says where the server keeps running after a pick, rather than being reloaded for it. */
const labels = {
  notices: "Problems",
  pending: "saved, not applied yet",
  overridden: "saved, applies once the variable is gone",
};

interface Location {
  directory: string;
  workspaceID?: string | undefined;
}

/** Whether an event is for this TUI's location; one without a location is for every location. */
function sameLocation(
  own: Location | undefined,
  other: Location | undefined,
): boolean {
  return (
    own === undefined ||
    other === undefined ||
    (other.directory === own.directory && other.workspaceID === own.workspaceID)
  );
}

/**
 * What a pick changed, for its toast. A session stores its own model, so the toast says whether the one on screen
 * follows the pick; without one, the pick shows in the sessions and subagents started from here on.
 */
function pickLine(using: string, session: SessionOutcome | undefined): string {
  if (session === undefined) {
    return `${using} for new sessions and subagents.`;
  }
  if ("switched" in session) {
    return `${using}. This session now uses ${session.switched}.`;
  }
  if ("same" in session) {
    return `${using}. This session stays on ${session.same}.`;
  }
  if ("kept" in session) {
    return `${using} for new sessions; this session keeps ${session.kept}, which no profile gives ${session.agent} now.`;
  }
  return `${using} for new sessions; this session could not be switched (${session.failed}).`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The models the TUI has listed for the location, grouped by provider; empty until it has listed them. */
function listedProviders(context: Context): ConnectedProvider[] {
  const providers = new Map<string, Record<string, unknown>>();
  for (const model of context.data.location.model.list(context.location) ??
    []) {
    const models = providers.get(model.providerID) ?? {};
    models[model.id] = true;
    providers.set(model.providerID, models);
  }
  return [...providers].map(([id, models]) => ({ id, models }));
}

function registerModelConfig(
  host: Host,
  context: Context,
  loadValueViewer: ValueViewerLoader | undefined,
  runtime: TuiRuntime,
): Plugin.Cleanup {
  let disposed = false;
  let flow = 0;
  let shownNotices = new Set<string>();
  /** The value on screen, which the scroll and back keys act on. */
  let shownValue: { view: ValueView; back: () => void } | undefined;

  const toast = (variant: "info" | "success" | "warning", lines: string[]) => {
    context.ui.toast.show({
      variant,
      title: toastTitle,
      message: lines.join("\n"),
      duration: variant === "warning" ? 10_000 : 5_000,
    });
  };

  // The host keeps one client for the plugin's lifetime and reconnects it itself when its server restarts.
  const server = () => context.client.rpc(modelProfilesRpc);
  const here = () =>
    context.location === undefined
      ? {}
      : {
          location: {
            directory: context.location.directory,
            ...(context.location.workspaceID === undefined
              ? {}
              : { workspaceID: context.location.workspaceID }),
          },
        };

  const readView = async (): Promise<ModelConfigView> => {
    const view = readModelConfigView(await server().view({}, here()));
    if (view === undefined) {
      throw new Error("its answer could not be read");
    }
    return view;
  };

  /** A problem is new until it disappears from a later report. */
  const takeNewNotices = (notices: readonly string[]): string[] => {
    const fresh = notices.filter((notice) => !shownNotices.has(notice));
    shownNotices = new Set(notices);
    return fresh;
  };

  const announceFallbacks = (notices: readonly string[]) => {
    const fresh = takeNewNotices(notices);
    if (fresh.length > 0) {
      toast("warning", fallbackToastLines(fresh));
    }
  };

  const stopping = new AbortController();
  const stopped = (): boolean => stopping.signal.aborted;
  /** Waits before the next subscription, or until the plugin is disposed. */
  const retryDelay = (): Promise<void> =>
    new Promise((resolve) => {
      const wait = new AbortController();
      const done = () => {
        wait.abort();
        resolve();
      };
      const timer = setTimeout(done, runtime.subscribeRetryDelay);
      wait.signal.addEventListener("abort", () => {
        clearTimeout(timer);
      });
      stopping.signal.addEventListener("abort", done, {
        once: true,
        signal: wait.signal,
      });
    });

  /** Toasts the problems the server has now: at the start, and after a time in which nothing was listening. */
  const catchUp = (): void => {
    readView()
      .then((view) => {
        if (!disposed) {
          announceFallbacks(view.report.notices);
        }
      })
      .catch(() => undefined);
  };

  /** Set while a subscription to the server's problems is open. */
  let listening = false;
  let listenFailures = 0;
  /**
   * Listens for the server's problems. The stream ends when the server restarts, so it is opened again after a
   * delay; after `subscribeAttemptLimit` failures in a row it stays closed until /model-config opens. An event, or a
   * stream that stayed open for a while, starts the count again.
   */
  const listen = (): void => {
    if (listening || stopped()) {
      return;
    }
    listening = true;
    const run = async (): Promise<void> => {
      while (!stopped()) {
        const opened = Date.now();
        try {
          for await (const event of server().events.subscribe("changed", {
            signal: stopping.signal,
          })) {
            listenFailures = 0;
            if (!stopped() && sameLocation(context.location, event.location)) {
              announceFallbacks(readChangedNotices(event.data));
            }
          }
        } catch {
          // An ended stream and a failed one are retried alike.
        }
        if (stopped()) {
          return;
        }
        if (Date.now() - opened >= (runtime.subscribeHealthyAfter ?? 60_000)) {
          listenFailures = 0;
        }
        listenFailures += 1;
        if (listenFailures >= subscribeAttemptLimit) {
          // Until /model-config opens, problems are only listed there.
          return;
        }
        await retryDelay();
        if (!stopped()) {
          // Whatever the server reported while nothing was listening.
          catchUp();
        }
      }
    };
    run()
      .catch(() => undefined)
      .finally(() => {
        listening = false;
      });
  };
  listen();

  /** The session on screen, if any. */
  const readRoute = (): string | undefined => {
    try {
      const route = context.ui.router.current();
      return route.type === "session" ? route.sessionID : undefined;
    } catch {
      return undefined;
    }
  };
  /**
   * Whether the prompt's selected model differs from the one the session stores. It does after the user picked a
   * model, or switched to an agent with another model, without sending a prompt since.
   */
  const hasUnsentChoice = (sessionID: string): boolean => {
    try {
      const stored = context.data.session.get(sessionID)?.model;
      const selected = context.ui.model.current();
      if (stored === undefined || selected === undefined) {
        return false;
      }
      const variant = (value: string | undefined) =>
        value === undefined || value === "default" ? undefined : value;
      return (
        stored.providerID !== selected.providerID ||
        stored.id !== selected.modelID ||
        variant(stored.variant) !== variant(selected.variant)
      );
    } catch {
      return false;
    }
  };

  const choose = async (view: ModelConfigView, choice: ModelConfigChoice) => {
    const label =
      choice.kind === "save"
        ? profileLabel(choice.profile)
        : `defaultProfile (${view.defaultProfile ?? "none"})`;
    let error: string | undefined;
    let report: ModelProfilesReport | undefined;
    let notApplied: string | undefined;
    let session: SessionOutcome | undefined;
    const route = readRoute();
    const unsent = route !== undefined && hasUnsentChoice(route);
    try {
      const result = readSelectResult(
        await server().select(
          // A session with a choice the user has not sent yet is theirs to move: the TUI applies that choice with
          // the next prompt, whatever the server switched the session to.
          selectInput(choice, unsent ? undefined : route),
          here(),
        ),
      );
      error =
        result === undefined
          ? "the server plugin's answer could not be read"
          : result.error;
      report = result?.view.report;
      notApplied = result?.notApplied;
      session = result?.session;
    } catch (failure) {
      error = errorText(failure);
    }
    if (disposed) {
      return;
    }
    if (error !== undefined || report === undefined) {
      toast("warning", [`Could not save ${label}: ${error ?? "no answer"}`]);
      return;
    }
    const fresh = takeNewNotices(report.notices);
    if (notApplied !== undefined) {
      toast("warning", [
        `Saved ${label}, but it is not applied yet (${notApplied}). Opening /model-config tries again.`,
        ...fallbackToastLines(fresh),
      ]);
      return;
    }
    if (report.environmentProfile !== undefined) {
      toast(fresh.length > 0 ? "warning" : "info", [
        `Saved ${label} for this worktree. ${host.variables.profile}=${report.environmentProfile} still applies to this ${host.name} server.`,
        ...fallbackToastLines(fresh),
      ]);
      return;
    }
    const using = `Using ${profileLabel(report.profile)}`;
    toast(
      fresh.length > 0 || (session !== undefined && "failed" in session)
        ? "warning"
        : "success",
      [
        unsent
          ? `${using} for new sessions; this session was left alone, since it has a model or agent choice you have not sent yet.`
          : pickLine(using, session),
        ...fallbackToastLines(fresh),
      ],
    );
  };

  /**
   * Shows a list and answers the row that was picked, "back" for the Back action a list below the first one has, or
   * undefined when the dialog closed some other way.
   */
  const select = async (
    input: {
      title: string;
      options: SelectOption[];
      current?: string;
    },
    nested = false,
  ): Promise<string | undefined> => {
    const went = { back: false };
    const picked = context.ui.dialog.select<string>({
      ...input,
      ...(nested
        ? {
            actions: [
              {
                bind: "left",
                title: "Back",
                selection: "none" as const,
                onTrigger: () => {
                  // An action leaves the dialog open, and closing it resolves the pick without a value.
                  went.back = true;
                  context.ui.dialog.clear();
                },
              },
            ],
          }
        : {}),
    });
    context.ui.dialog.set({ size: "large" });
    const value = await picked;
    return went.back ? "back" : value;
  };

  /**
   * Shows a value until the user goes back or the dialog closes. A dialog that closed some other way, by Escape or
   * because another dialog took its place, ends the whole flow: reopening the list would replace that other dialog.
   */
  const showValue = async (
    title: string,
    message: string,
  ): Promise<"back" | "closed" | "failed"> => {
    if (loadValueViewer === undefined) {
      return "failed";
    }
    let view: ValueView;
    try {
      view = (await loadValueViewer(context))(title, message);
    } catch {
      return "failed";
    }
    if (disposed) {
      view.dispose();
      return "closed";
    }
    return new Promise((resolve) => {
      let outcome: "back" | "closed" = "closed";
      const shown = {
        view,
        back: () => {
          outcome = "back";
          context.ui.dialog.clear();
        },
      };
      shownValue = shown;
      context.ui.dialog.show(
        () => view.element,
        () => {
          // The host destroys the view once it has taken it off the screen.
          if (shownValue === shown) {
            shownValue = undefined;
          }
          resolve(outcome);
        },
      );
      context.ui.dialog.set({ size: "large" });
    });
  };

  /** Shows a value and says whether the flow goes on. A value that cannot be shown is toasted instead. */
  const readValue = async (title: string, message: string) => {
    const outcome = await showValue(title, message);
    if (outcome === "failed" && !disposed) {
      toast("info", [title, message]);
    }
    return outcome !== "closed";
  };

  const open = async () => {
    // Opening the dialog is also the way to listen again after the subscription gave up.
    listenFailures = 0;
    listen();
    const revision = ++flow;
    const current = () => !disposed && revision === flow;
    let view: ModelConfigView;
    try {
      view = await readView();
    } catch (error) {
      if (current()) {
        toast("warning", [
          `Could not read model refs from the server plugin (${errorText(error)}). Check that ${host.packageName} is in plugins in ${host.configFile}.`,
        ]);
      }
      return;
    }
    if (!current()) {
      return;
    }
    const { report } = view;
    // The dialog lists every problem, so none of them needs a toast afterwards.
    takeNewNotices(report.notices);

    const showRef = async (ref: RefResolution): Promise<boolean> => {
      let selected: string | undefined;
      while (current()) {
        const options = modelRefOptions(
          host,
          ref,
          listedProviders(context),
          view.yielded,
        );
        const value = await select(
          {
            title: `Model ref: ${ref.ref}`,
            options,
            ...(selected === undefined ? {} : { current: selected }),
          },
          true,
        );
        if (value === undefined || !current()) {
          return false;
        }
        if (value === "back") {
          return true;
        }
        const option = options.find((candidate) => candidate.value === value);
        if (option?.description !== undefined) {
          const shown = await readValue(
            option.title,
            value.startsWith("parameter:")
              ? JSON.stringify(
                  JSON.parse(option.description) as unknown,
                  null,
                  2,
                )
              : option.description,
          );
          if (!shown) {
            return false;
          }
        }
        selected = value;
      }
      return false;
    };

    let selected =
      report.profile === null ? "defaults" : `profile:${report.profile}`;
    while (current()) {
      const value = await select({
        title: "Model config",
        options: modelConfigOptions(host, {
          report,
          profiles: report.profiles,
          savedProfile: view.saved?.profile,
          defaultProfile: view.defaultProfile,
          notices: report.notices,
          labels,
          ...(view.yielded === undefined ? {} : { ownModels: view.yielded }),
        }),
        current: selected,
      });
      if (value === undefined || !current()) {
        return;
      }
      selected = value;
      const notice = selectedNotice(value, report.notices);
      if (notice !== undefined) {
        if (!(await readValue("Problem", notice))) {
          return;
        }
        continue;
      }
      if (value.startsWith("ref:")) {
        const ref = report.refs.find(
          (entry) => entry.ref === value.slice("ref:".length),
        );
        if (ref !== undefined && !(await showRef(ref))) {
          return;
        }
        continue;
      }
      const choice = selectedChoice(value);
      if (choice !== undefined) {
        await choose(view, choice);
        return;
      }
    }
  };

  context.keymap.layer(() => ({
    commands: [
      {
        id: "model-profiles.config",
        title: "Model config",
        group: "Model",
        palette: true,
        slash: { name: "model-config" },
        run: () => {
          open().catch(() => undefined);
        },
      },
    ],
  }));
  if (loadValueViewer !== undefined) {
    const whileShown = () => shownValue !== undefined;
    const scroll =
      (delta: number, unit: "viewport" | "content") => (): void => {
        shownValue?.view.scrollBy(delta, unit);
      };
    context.keymap.layer(() => ({
      mode: "modal",
      commands: [
        {
          bind: "pageup",
          enabled: whileShown,
          run: scroll(-1 / 2, "viewport"),
        },
        {
          bind: "pagedown",
          enabled: whileShown,
          run: scroll(1 / 2, "viewport"),
        },
        { bind: "home", enabled: whileShown, run: scroll(-1, "content") },
        { bind: "end", enabled: whileShown, run: scroll(1, "content") },
        {
          bind: "return",
          enabled: whileShown,
          run: () => {
            shownValue?.back();
          },
        },
      ],
    }));
  }

  readView()
    .then((view) => {
      if (disposed) {
        return;
      }
      announceFallbacks(view.report.notices);
      // The server part reads the profile variable, and with a shared background server that is not this terminal.
      const own = processProfile(host, runtime.environment);
      const { environmentProfile } = view.report;
      if (
        own !== undefined &&
        own !== environmentProfile &&
        host.serverVariableHint !== undefined
      ) {
        toast("warning", [
          `${host.variables.profile}=${own} is set in this terminal, but the ${host.name} server ${environmentProfile === undefined ? "runs without it" : `runs with ${host.variables.profile}=${environmentProfile}`}, so it does not apply. ${host.serverVariableHint}`,
        ]);
      }
    })
    .catch(() => undefined);

  return () => {
    disposed = true;
    flow += 1;
    stopping.abort();
    shownValue?.view.dispose();
    shownValue = undefined;
  };
}

/** The TUI plugin for a host on the OpenCode 2 plugin API: the `./tui` export of its package. */
export function createTuiPlugin(
  host: Host,
  loadValueViewer?: ValueViewerLoader,
  runtime: TuiRuntime = {
    subscribeRetryDelay: 1_000,
    environment: process.env,
  },
): Plugin.Definition {
  return {
    id: "model-profiles",
    setup: (context) =>
      registerModelConfig(host, context, loadValueViewer, runtime),
  };
}
