import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

type Version = [major: number, minor: number, patch: number];

/** A released version, as in "2.4.3"; prereleases are not hosts the package supports. */
function parse(version: string): Version | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match === null
    ? undefined
    : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(left: Version, right: Version): number {
  for (const index of [0, 1, 2] as const) {
    if (left[index] !== right[index]) {
      return left[index] - right[index];
    }
  }
  return 0;
}

export function sameVersion(left: string, right: string): boolean {
  const [first, second] = [parse(left), parse(right)];
  return (
    first !== undefined && second !== undefined && compare(first, second) === 0
  );
}

/** Whether a version is in a supported range, which is written as one minor line such as "2.4.x", from its floor. */
export function inRange(
  version: string,
  range: string,
  floor: string,
): boolean {
  const line = /^(\d+)\.(\d+)\.x$/.exec(range);
  assert.ok(line !== null, `Unsupported range form: ${range}`);
  const [parsed, lowest] = [parse(version), parse(floor)];
  assert.ok(lowest !== undefined, `Invalid floor: ${floor}`);
  return (
    parsed?.[0] === Number(line[1]) &&
    parsed[1] === Number(line[2]) &&
    compare(parsed, lowest) >= 0
  );
}

/**
 * The host version a native lane runs: the one asked for, or the newest release in the supported range. The registry
 * is always asked, with a cache of its own, so neither a lockfile nor cached metadata can pick an older host.
 */
export async function resolveNativeVersion(options: {
  /** The host's npm release package, such as "@opencode/cli". */
  cliPackage: string;
  npm: string;
  range: string;
  floor: string;
  cache: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  requested?: string | undefined;
}): Promise<string> {
  const { range, floor, requested } = options;
  assert.ok(inRange(floor, range, floor), `${floor} is not in ${range}`);
  if (requested !== undefined && requested !== "latest-compatible") {
    assert.ok(
      inRange(requested, range, floor),
      `${requested} is not a supported version (${range} from ${floor})`,
    );
    return requested;
  }
  await mkdir(options.cache, { recursive: true });
  const freshCache = await mkdtemp(join(options.cache, "resolution-"));
  try {
    const result = await execute(
      process.execPath,
      [
        options.npm,
        "view",
        `${options.cliPackage}@${range}`,
        "version",
        "--json",
        "--prefer-online",
        "--prefer-offline=false",
        "--offline=false",
        "--fetch-retries=0",
        "--cache",
        freshCache,
      ],
      { env: options.env, timeout: 60_000, signal: options.signal },
    );
    const value: unknown = JSON.parse(result.stdout);
    const versions = (
      typeof value === "string" ? [value] : Array.isArray(value) ? value : []
    ).filter(
      (version): version is string =>
        typeof version === "string" && inRange(version, range, floor),
    );
    const newest = versions
      .map((version) => ({ version, parsed: parse(version) }))
      .sort((left, right) =>
        left.parsed === undefined || right.parsed === undefined
          ? 0
          : compare(right.parsed, left.parsed),
      )
      .at(0)?.version;
    assert.ok(
      newest !== undefined,
      `No ${options.cliPackage} release in ${range} from ${floor}`,
    );
    return newest;
  } finally {
    await rm(freshCache, { recursive: true, force: true });
  }
}
