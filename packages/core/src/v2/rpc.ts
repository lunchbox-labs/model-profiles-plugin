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

/** A `builtins` entry that is not used because the built-in agent sets a model of its own. */
export interface YieldedBuiltin {
  agent: string;
  ref: string;
  /** The agent's own model, which it keeps. */
  model: string;
}

/** What `/model-config` shows: what the server applied, and the choices models.jsonc and the state file hold now. */
export interface ModelConfigView {
  report: ModelProfilesReport;
  /** The worktree's saved choice; absent when none is saved. `profile: null` is "defaults only". */
  saved?: { profile: string | null };
  defaultProfile?: string;
  yielded?: YieldedBuiltin[];
}

function readYielded(value: unknown): YieldedBuiltin[] {
  return Array.isArray(value)
    ? (value as unknown[]).flatMap((entry) =>
        isRecord(entry) &&
        typeof entry.agent === "string" &&
        typeof entry.ref === "string" &&
        typeof entry.model === "string"
          ? [{ agent: entry.agent, ref: entry.ref, model: entry.model }]
          : [],
      )
    : [];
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
  const yielded = readYielded(value.yielded);
  return {
    report: value.report,
    ...(saved === undefined ? {} : { saved }),
    ...(typeof value.defaultProfile === "string"
      ? { defaultProfile: value.defaultProfile }
      : {}),
    ...(yielded.length === 0 ? {} : { yielded }),
  };
}

/**
 * What a pick did to the session it was made in. A session stores the model it runs on, so it follows a pick only
 * when the server switches it: `switched` names the model it now uses, `same` the one both selections give its
 * agent, `kept` the one it stays on because no profile gives its `agent` that model, and `failed` says why the
 * switch did not happen.
 */
export type SessionOutcome =
  | { switched: string }
  | { same: string }
  | { kept: string; agent: string }
  | { failed: string };

export function readSessionOutcome(value: unknown): SessionOutcome | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.switched === "string") {
    return { switched: value.switched };
  }
  if (typeof value.same === "string") {
    return { same: value.same };
  }
  if (typeof value.kept === "string" && typeof value.agent === "string") {
    return { kept: value.kept, agent: value.agent };
  }
  return typeof value.failed === "string"
    ? { failed: value.failed }
    : undefined;
}

/** The `select` method's result: the view after the pick, and why the pick was not saved when it was not. */
export interface SelectResult {
  view: ModelConfigView;
  error?: string;
  /** Why a pick that was saved is not applied yet, when the server could not rebuild its agents for it. */
  notApplied?: string;
  /**
   * What the pick did to the session it named; absent when it named none, the session's agent gets no model from a
   * ref, or the server's profile variable decides the profile, so the pick changed nothing that is applied.
   */
  session?: SessionOutcome;
}

export function readSelectResult(value: unknown): SelectResult | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const view = readModelConfigView(value.view);
  if (view === undefined) {
    return undefined;
  }
  const session = readSessionOutcome(value.session);
  return {
    view,
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(typeof value.notApplied === "string"
      ? { notApplied: value.notApplied }
      : {}),
    ...(session === undefined ? {} : { session }),
  };
}

/** A pick, and the session it was made in when the TUI shows one. */
export function selectInput(
  choice: ModelConfigChoice,
  sessionID?: string,
): Record<string, unknown> {
  return {
    ...(choice.kind === "save"
      ? { profile: choice.profile }
      : { followDefaultProfile: true }),
    ...(sessionID === undefined ? {} : { sessionID }),
  };
}

export function readSelectSession(value: unknown): string | undefined {
  return isRecord(value) &&
    typeof value.sessionID === "string" &&
    value.sessionID !== ""
    ? value.sessionID
    : undefined;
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
