import { isRecord } from "./models-file.ts";
import type { ProfileSource, RefResolution } from "./resolution.ts";

/** What the server applied. Each plugin API has its own way to get it to the TUI. */
export interface ModelProfilesReport {
  version: 1;
  configFile: string;
  selectionFile: string;
  worktree: string;
  profiles: string[];
  profile: string | null;
  profileSource: ProfileSource;
  environmentProfile?: string;
  refs: RefResolution[];
  notices: string[];
}

export function isReport(value: unknown): value is ModelProfilesReport {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.configFile === "string" &&
    typeof value.selectionFile === "string" &&
    typeof value.worktree === "string" &&
    (value.profile === null || typeof value.profile === "string") &&
    Array.isArray(value.profiles) &&
    Array.isArray(value.refs) &&
    Array.isArray(value.notices)
  );
}
