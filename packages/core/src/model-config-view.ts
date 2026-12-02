import type { Host } from "./host.ts";
import type { ModelProfilesReport } from "./report.ts";
import { type ProfileSource, unavailableModelNotice } from "./resolution.ts";
import type { SavedProfile } from "./selection.ts";
import { isRecord } from "./models-file.ts";

/** A row of a select dialog, in the shape both plugin APIs take. */
export interface SelectOption {
  title: string;
  value: string;
  description?: string;
  footer?: string;
  category?: string;
}

export function profileLabel(profile: string | null): string {
  return profile ?? "Defaults only";
}

type RefResolution = ModelProfilesReport["refs"][number];

function modelLabel(host: Host, ref: RefResolution): string {
  if (ref.model === undefined) {
    return `not defined, ${host.name}'s model`;
  }
  const settings = Array.isArray(ref.settings) ? ref.settings : [];
  const details = [
    ...(ref.variant === undefined ? [] : [ref.variant]),
    ...(settings.length === 0 ? [] : [`sets ${settings.join(", ")}`]),
  ];
  const model =
    details.length === 0 ? ref.model : `${ref.model} (${details.join("; ")})`;
  return ref.unavailable === true
    ? `${model}, unavailable, ${host.name}'s model`
    : model;
}

export interface ConnectedProvider {
  id: string;
  models: Record<string, unknown>;
}

function unavailableModel(
  ref: RefResolution,
  providers: readonly ConnectedProvider[],
): boolean {
  if (ref.model === undefined || ref.unavailable === true) {
    return true;
  }
  if (providers.length === 0) {
    return false;
  }
  const separator = ref.model.indexOf("/");
  const provider = providers.find(
    (entry) => entry.id === ref.model?.slice(0, separator),
  );
  return (
    provider === undefined ||
    !Object.hasOwn(provider.models, ref.model.slice(separator + 1))
  );
}

/**
 * The server's config hook runs before providers load, so the TUI checks resolved models against them until
 * the server has marked a ref unavailable itself. With no provider list (not loaded yet) nothing is reported.
 */
export function unavailableModelNotices(
  host: Host,
  refs: readonly RefResolution[],
  providers: readonly ConnectedProvider[],
): string[] {
  if (providers.length === 0) {
    return [];
  }
  return refs.flatMap((ref) => {
    if (
      ref.model === undefined ||
      ref.unavailable === true ||
      ref.agents.length === 0
    ) {
      return [];
    }
    const separator = ref.model.indexOf("/");
    const providerId = ref.model.slice(0, separator);
    const provider = providers.find((candidate) => candidate.id === providerId);
    if (!unavailableModel(ref, providers)) {
      return [];
    }
    return [
      unavailableModelNotice(
        host,
        ref.ref,
        ref.model,
        ref.agents,
        provider !== undefined,
      ),
    ];
  });
}

function sourceLabel(host: Host, source: ProfileSource): string {
  switch (source) {
    case "environment":
      return host.variables.profile;
    case "saved":
      return "saved";
    case "defaultProfile":
      return "defaultProfile";
    case "none":
      return "no profile chosen";
  }
}

/** A built-in agent whose `builtins` entry is not used, because the agent sets a model of its own. */
export interface OwnModelAgent {
  agent: string;
  ref: string;
  model: string;
}

export interface ModelConfigViewInput {
  report: ModelProfilesReport;
  /** Profiles in models.jsonc now, which may be newer than the report. */
  profiles: string[];
  /** The worktree's saved choice now; it differs from the report while a pick waits for a reload. */
  savedProfile: SavedProfile;
  defaultProfile: string | undefined;
  notices: string[];
  /** Wording that differs where the server outlives the picker: the notices' heading and what a saved pick waits for. */
  labels?: {
    notices?: string;
    pending?: string;
    overridden?: string;
  };
  /** Shown on the ref's row where the host's adapter reports them. */
  ownModels?: readonly OwnModelAgent[];
}

export type ModelConfigChoice =
  { kind: "save"; profile: string | null } | { kind: "followDefaultProfile" };

const followDefaultProfileValue = "follow-default-profile";

/** The agents that use a ref, and the built-ins its `builtins` entry would have given it but that set a model themselves. */
function agentsLabel(
  ref: RefResolution,
  ownModels: readonly OwnModelAgent[],
): string {
  const parts = [
    ...(ref.agents.length === 0 ? [] : [ref.agents.join(", ")]),
    ...ownModels
      .filter((entry) => entry.ref === ref.ref)
      .map((entry) => `${entry.agent} keeps its own model`),
  ];
  return parts.length === 0 ? "No agents" : parts.join("; ");
}

export function modelConfigOptions(
  host: Host,
  input: ModelConfigViewInput,
): SelectOption[] {
  const { report, savedProfile, defaultProfile } = input;
  const profileCategory =
    report.environmentProfile === undefined
      ? "Profile for this worktree"
      : `Profile for this worktree (${host.variables.profile}=${report.environmentProfile} overrides it)`;
  const pending =
    savedProfile !== undefined &&
    (report.profileSource !== "saved" || savedProfile !== report.profile);
  const footer = (profile: string | null) => {
    const marks = [
      ...(profile === report.profile
        ? [`current, ${sourceLabel(host, report.profileSource)}`]
        : []),
      ...(pending && profile === savedProfile
        ? [
            report.environmentProfile === undefined
              ? (input.labels?.pending ?? "saved, applies on reload")
              : (input.labels?.overridden ?? "saved for later processes"),
          ]
        : []),
    ];
    return marks.length === 0 ? {} : { footer: marks.join("; ") };
  };
  const choices: (string | null)[] = [null, ...input.profiles];
  return [
    ...(defaultProfile === undefined || savedProfile === undefined
      ? []
      : [
          {
            title: `Follow defaultProfile (${defaultProfile})`,
            value: followDefaultProfileValue,
            category: profileCategory,
            description: "Forget the saved choice for this worktree",
          },
        ]),
    ...choices.map((profile) => ({
      title: profileLabel(profile),
      value: profile === null ? "defaults" : `profile:${profile}`,
      category: profileCategory,
      ...footer(profile),
      description:
        profile === null ? "Use only the defaults in models.jsonc" : undefined,
    })),
    ...report.refs.map((ref) => ({
      title: `${ref.ref} → ${modelLabel(host, ref)}`,
      value: `ref:${ref.ref}`,
      category: "Model refs",
      description: agentsLabel(ref, input.ownModels ?? []),
      footer:
        ref.source === "unresolved" || ref.unavailable === true
          ? "fallback"
          : ref.source,
    })),
    ...input.notices.map((notice, index) => ({
      title: notice,
      value: `notice:${index}`,
      category: input.labels?.notices ?? "Fallbacks",
    })),
  ];
}

/** Fallback rows can be cut off in the list, so choosing one shows its full text. */
export function selectedNotice(
  value: string,
  notices: readonly string[],
): string | undefined {
  return value.startsWith("notice:")
    ? notices[Number(value.slice("notice:".length))]
    : undefined;
}

export function selectedChoice(value: string): ModelConfigChoice | undefined {
  if (value === followDefaultProfileValue) {
    return { kind: "followDefaultProfile" };
  }
  if (value === "defaults") {
    return { kind: "save", profile: null };
  }
  return value.startsWith("profile:")
    ? { kind: "save", profile: value.slice("profile:".length) }
    : undefined;
}

export function modelRefOptions(
  host: Host,
  ref: RefResolution,
  providers: readonly ConnectedProvider[] = [],
  ownModels: readonly OwnModelAgent[] = [],
): SelectOption[] {
  const identifier = ref.model ?? "";
  const separator = identifier.indexOf("/");
  const fields: [string, string][] = [
    [
      "Provider",
      separator < 0 ? "Not resolved" : identifier.slice(0, separator),
    ],
    ["Model", separator < 0 ? "Not resolved" : identifier.slice(separator + 1)],
    ["Agents", ref.agents.length === 0 ? "No agents" : ref.agents.join(", ")],
    ["Source", ref.source],
    [
      "Status",
      unavailableModel(ref, providers)
        ? `Fallback to ${host.name}'s model`
        : providers.length === 0
          ? "Availability not checked"
          : "Available",
    ],
    // A `builtins` entry applies only to a built-in without a model of its own.
    ...ownModels
      .filter((entry) => entry.ref === ref.ref)
      .map((entry): [string, string] => [
        "Not used by",
        `${entry.agent}, which sets ${entry.model} itself`,
      ]),
  ];
  const parameters =
    ref.parameters ??
    (ref.variant === undefined ? {} : { variant: ref.variant });
  const values = Object.entries(parameters).flatMap(([key, value]) =>
    key === "options" && isRecord(value) && Object.keys(value).length > 0
      ? Object.entries(value).map(
          ([name, setting]) => [`options.${name}`, setting] as const,
        )
      : [[key, value] as const],
  );
  return [
    ...fields.map(([title, description], index) => ({
      title,
      description,
      value: `field:${index}`,
      category: "Model ref",
    })),
    ...values.map(([title, value], index) => ({
      title,
      description: JSON.stringify(value),
      value: `parameter:${index}`,
      category: "Parameters",
    })),
    ...(ref.parameters === undefined
      ? (ref.settings ?? []).map((title, index) => ({
          title,
          description:
            "Value not reported by this server; reload with the current plugin",
          value: `unreported:${index}`,
          category: "Parameters",
        }))
      : []),
    ...(values.length === 0 && (ref.settings?.length ?? 0) === 0
      ? [
          {
            title: "No parameters configured",
            value: "empty",
            category: "Parameters",
          },
        ]
      : []),
    { title: "← Back", value: "back", category: "Navigation" },
  ];
}

/** One toast line per problem would bury the message, so a toast names the first and points to the dialog. */
export function fallbackToastLines(notices: readonly string[]): string[] {
  const more = notices.length - 1;
  return more <= 0
    ? [...notices]
    : [
        ...notices.slice(0, 1),
        `${more} more ${more === 1 ? "problem" : "problems"}; see /model-config.`,
      ];
}
