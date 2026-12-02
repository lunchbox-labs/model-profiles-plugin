import type { Rpc } from "@opencode/plugin";
import type { ModelConfigChoice } from "../model-config-view.ts";
import { isRecord } from "../models-file.ts";
import { type ModelProfilesReport, isReport } from "../report.ts";

const anyObject = { type: "object" } as const;

/**
 * How the TUI plugin reaches the server plugin. The server holds the state, so the TUI asks it for what it applied
 * and asks it to save a pick; `changed` tells the TUI when the problems to show have changed.
 */
export const modelProfilesRpc = {
  id: "model-profiles",
  methods: {
    view: { input: anyObject, output: anyObject },
    select: { input: anyObject, output: anyObject },
  },
  events: {
    changed: { schema: anyObject },
  },
} as const satisfies Rpc.PortableDefinition;

/** What `/model-config` shows: what the server applied, and the choices models.jsonc and the state file hold now. */
export interface ModelConfigView {
  report: ModelProfilesReport;
  /** The worktree's saved choice; absent when none is saved. `profile: null` is "defaults only". */
  saved?: { profile: string | null };
  defaultProfile?: string;
}

export function readModelConfigView(
  value: unknown,
): ModelConfigView | undefined {
  if (!isRecord(value) || !isReport(value.report)) {
    return undefined;
  }
  const saved =
    isRecord(value.saved) &&
    (value.saved.profile === null || typeof value.saved.profile === "string")
      ? { profile: value.saved.profile }
      : undefined;
  return {
    report: value.report,
    ...(saved === undefined ? {} : { saved }),
    ...(typeof value.defaultProfile === "string"
      ? { defaultProfile: value.defaultProfile }
      : {}),
  };
}

/** The `select` method's result: the view after the pick, and why the pick was not saved when it was not. */
export interface SelectResult {
  view: ModelConfigView;
  error?: string;
  /** Why a pick that was saved is not applied yet, when the server could not rebuild its agents for it. */
  notApplied?: string;
}

export function readSelectResult(value: unknown): SelectResult | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const view = readModelConfigView(value.view);
  if (view === undefined) {
    return undefined;
  }
  return {
    view,
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(typeof value.notApplied === "string"
      ? { notApplied: value.notApplied }
      : {}),
  };
}

export function selectInput(
  choice: ModelConfigChoice,
): Record<string, unknown> {
  return choice.kind === "save"
    ? { profile: choice.profile }
    : { followDefaultProfile: true };
}

export function readSelectInput(value: unknown): ModelConfigChoice | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (value.followDefaultProfile === true) {
    return { kind: "followDefaultProfile" };
  }
  return value.profile === null ||
    (typeof value.profile === "string" && value.profile !== "")
    ? { kind: "save", profile: value.profile }
    : undefined;
}

export function readChangedNotices(value: unknown): string[] {
  return isRecord(value) && Array.isArray(value.notices)
    ? value.notices.filter((notice) => typeof notice === "string")
    : [];
}
