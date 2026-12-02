import type { Host } from "../host.ts";

/** What the OpenCode 1 plugin API's adapter reads from a host besides the shared profile. */
export interface V1Host extends Host {
  /** The host package's root directory, which a `file:` plugin entry may point at instead of the npm name. */
  readonly packageRoot: string;
  readonly variables: Host["variables"] & {
    /** Points the host at a models.dev catalog file instead of its cached copy, such as KILO_MODELS_PATH. */
    readonly modelsPath: string;
  };
  /**
   * Where the host downloads its models.dev catalog from: the variable that overrides the source, such as
   * KILO_MODELS_URL, and the source it uses when that is unset or empty. The host caches the default source as
   * `models.json` and any other as `models-<sha1 of the URL>.json`.
   */
  readonly modelsUrl: {
    readonly variable: string;
    readonly defaultUrl: string;
  };
  /** Variables the host's own provider loaders read besides the catalog's lists, such as Bedrock's region. */
  readonly loaderVariables: readonly string[];
  /**
   * Non-secret, host-specific facts that decide which providers connect, added to the provider setup key. It gets
   * the parsed `auth.json` (undefined without one) and must never return a credential.
   */
  readonly providerSetup?: (input: {
    config: Record<string, unknown>;
    environment: NodeJS.ProcessEnv;
    auth: unknown;
  }) => Record<string, unknown>;
}
