/**
 * What differs between the hosts that load the plugin: OpenCode and Kilo CLI, an OpenCode fork. Each host package
 * passes its own profile to the core, which reads every host name, directory, variable and agent name from it. The
 * adapter for a plugin API may need more: `v1/host.ts` adds what the OpenCode 1 plugin API's adapter reads.
 */
export interface Host {
  /** The host's name in messages, such as "OpenCode". */
  readonly name: string;
  /** The host package's npm name, named in messages that say where to add the plugin. */
  readonly packageName: string;
  /** The host's main config file, named in messages, such as "opencode.jsonc". */
  readonly configFile: string;
  /** The folder the host keeps under each XDG base directory, such as "opencode". */
  readonly directoryName: string;
  readonly variables: {
    /** Selects a profile for one process, such as OPENCODE_MODEL_PROFILE. */
    readonly profile: string;
    /** The host's global config directory override, such as OPENCODE_CONFIG_DIR. */
    readonly configDirectory: string;
    /** Replaces the home directory in the host's tests, such as OPENCODE_TEST_HOME; `~` in configFile follows it. */
    readonly testHome: string;
  };
  /**
   * Set when the host drops line breaks from the home directory and the XDG base directories before using them,
   * so a stray one from a shell profile still names the same folder. Without it they are used as they are.
   */
  readonly trimsPathLineBreaks?: boolean;
  /** The host's built-in agents, which take refs from `builtins` in models.jsonc. */
  readonly builtInAgents: readonly string[];
  /**
   * Built-in agents the host renamed, old name to new name. The old name still works in `builtins` and in the
   * host config, and applies to the new agent unless the new name is set too.
   */
  readonly renamedAgents?: Readonly<Record<string, string>>;
  /**
   * Built-in agents the host enables only when one of these variables is "true" or "1". Without one, their
   * `builtins` entry is skipped with a notice instead of creating an agent the host does not run.
   */
  readonly experimentalAgents?: Readonly<Record<string, readonly string[]>>;
  /**
   * Keys of the host's agent entries that configure the agent rather than its model, besides the ones every host
   * has (`agentOnlyKeys` in models-file.ts). A ref that sets one gets a notice instead of a provider option.
   */
  readonly agentOnlyKeys?: readonly string[];
  /**
   * The separator the host writes between a model and its variant, such as "#" in "provider/model#high". A ref's
   * model may then carry its variant the same way. Without it a model is only ever "provider/model".
   */
  readonly variantSeparator?: string;
  /**
   * How to give the profile variable to the host's server where that is another process than the terminal's, as a
   * sentence for a toast. Without it the server reads the variable from the process the plugin runs in.
   */
  readonly serverVariableHint?: string;
  /**
   * Set when the host uses `<data directory>/state` as its state directory when that folder is writable at startup
   * and XDG_STATE_HOME is unset. The host decides once per process, so the plugin does too.
   */
  readonly stateInDataDirectory?: boolean;
}
