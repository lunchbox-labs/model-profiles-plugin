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
import {
  type ModelConfigView,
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
  loadValueViewer?: ValueViewerLoader,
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

  // The client is read at each call: the host replaces it when its server restarts.
  const server = () => context.client.rpc(modelProfilesRpc);
  const here = () =>
    context.location === undefined
      ? {}
      : { location: { directory: context.location.directory } };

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

  let unsubscribe: (() => void) | undefined;
  /** Listens for the server's problems. A subscription that failed is tried again whenever /model-config opens. */
  const subscribe = () => {
    if (unsubscribe !== undefined || disposed) {
      return;
    }
    try {
      unsubscribe = server().events.on("changed", (event) => {
        if (
          !disposed &&
          (context.location === undefined ||
            event.location.directory === context.location.directory)
        ) {
          announceFallbacks(readChangedNotices(event.data));
        }
      });
    } catch {
      // Until it works, problems are still listed by /model-config.
    }
  };
  subscribe();

  const choose = async (view: ModelConfigView, choice: ModelConfigChoice) => {
    const label =
      choice.kind === "save"
        ? profileLabel(choice.profile)
        : `defaultProfile (${view.defaultProfile ?? "none"})`;
    let error: string | undefined;
    let report: ModelProfilesReport | undefined;
    try {
      const result = readSelectResult(
        await server().select(selectInput(choice), here()),
      );
      error =
        result === undefined ? "its answer could not be read" : result.error;
      report = result?.view.report;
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
    if (report.environmentProfile !== undefined) {
      toast(fresh.length > 0 ? "warning" : "info", [
        `Saved ${label} for this worktree. ${host.variables.profile}=${report.environmentProfile} still applies to this ${host.name} server.`,
        ...fallbackToastLines(fresh),
      ]);
      return;
    }
    toast(fresh.length > 0 ? "warning" : "success", [
      `Using ${profileLabel(report.profile)}.`,
      ...fallbackToastLines(fresh),
    ]);
  };

  const select = (input: {
    title: string;
    options: SelectOption[];
    current?: string;
  }): Promise<string | undefined> => {
    const picked = context.ui.dialog.select<string>(input);
    context.ui.dialog.set({ size: "large" });
    return picked;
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
    subscribe();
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
        const options = modelRefOptions(host, ref, listedProviders(context));
        const value = await select({
          title: `Model ref: ${ref.ref}`,
          options,
          ...(selected === undefined ? {} : { current: selected }),
        });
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
        }),
        current: selected,
      });
      if (value === undefined || !current()) {
        return;
      }
      selected = value;
      const notice = selectedNotice(value, report.notices);
      if (notice !== undefined) {
        if (!(await readValue("Fallback", notice))) {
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
      if (!disposed) {
        announceFallbacks(view.report.notices);
      }
    })
    .catch(() => undefined);

  return () => {
    disposed = true;
    flow += 1;
    unsubscribe?.();
    shownValue?.view.dispose();
    shownValue = undefined;
  };
}

/** The TUI plugin for a host on the OpenCode 2 plugin API: the `./tui` export of its package. */
export function createTuiPlugin(
  host: Host,
  loadValueViewer?: ValueViewerLoader,
): Plugin.Definition {
  return {
    id: "model-profiles",
    setup: (context) => registerModelConfig(host, context, loadValueViewer),
  };
}
