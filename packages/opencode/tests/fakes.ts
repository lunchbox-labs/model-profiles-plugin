import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { Plugin as TuiPlugin } from "@opencode/plugin/tui";
import { modelsFilePath } from "@lunchbox-labs/model-profiles-core";
import { host } from "../src/host.ts";

export interface FakeAgent {
  id: string;
  name: string;
  model?: { providerID: string; id: string; variant?: string };
  request: {
    settings: Record<string, unknown>;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  };
}

/** An agent as OpenCode's config defines it: a declared `modelRef` sits in the request body. */
export function agent(
  id: string,
  given: { model?: string; variant?: string; modelRef?: unknown } = {},
): FakeAgent {
  const separator = given.model?.indexOf("/") ?? -1;
  return {
    id,
    name: id,
    ...(given.model === undefined
      ? {}
      : {
          model: {
            providerID: given.model.slice(0, separator),
            id: given.model.slice(separator + 1),
            ...(given.variant === undefined ? {} : { variant: given.variant }),
          },
        }),
    request: {
      settings: {},
      headers: {},
      body: "modelRef" in given ? { modelRef: given.modelRef } : {},
    },
  };
}

export function model(name: string, variants: string[] = []) {
  const separator = name.indexOf("/");
  return {
    providerID: name.slice(0, separator),
    id: name.slice(separator + 1),
    variants: variants.map((id) => ({ id })),
  };
}

export interface FakeEvent {
  type: string;
  location?: { directory: string; workspaceID?: string };
}

/** One subscription to the host's events, which a test feeds, fails or ends. */
export class FakeStream implements AsyncIterable<FakeEvent> {
  readonly types: readonly string[];
  private readonly queue: (FakeEvent | Error | "end")[] = [];
  private wake: (() => void) | undefined;
  private readonly signal: AbortSignal;

  constructor(input: { types: readonly string[]; signal: AbortSignal }) {
    this.types = input.types;
    this.signal = input.signal;
    this.signal.addEventListener("abort", () => this.wake?.(), { once: true });
  }

  push(event: FakeEvent): void {
    this.put(event);
  }

  fail(message: string): void {
    this.put(new Error(message));
  }

  end(): void {
    this.put("end");
  }

  get aborted(): boolean {
    return this.signal.aborted;
  }

  private put(item: FakeEvent | Error | "end"): void {
    this.queue.push(item);
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<FakeEvent> {
    for (;;) {
      while (this.queue.length === 0 && !this.signal.aborted) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
      if (this.signal.aborted) {
        return;
      }
      const item = this.queue.shift()!;
      if (item === "end") {
        return;
      }
      if (item instanceof Error) {
        throw item;
      }
      yield item;
    }
  }
}

type Transform = (editor: {
  list: () => FakeAgent[];
  get: (id: string) => FakeAgent | undefined;
  update: (id: string, change: (agent: FakeAgent) => void) => void;
  remove: (id: string) => void;
}) => void;

interface RequestEvent {
  agent?: string;
  model: { providerID: string; id: string };
  options: Record<string, unknown>;
}

interface Registered {
  run: Transform;
}

/**
 * The parts of OpenCode's server a plugin sees, with what a test needs to drive and inspect them. As in OpenCode, a
 * rebuild replays the transforms in the order they were registered, and the transform that adds the config's agents
 * is registered after every plugin's setup (`activate`).
 */
export interface FakeSessionModel {
  providerID: string;
  id: string;
  variant?: string;
}

export class FakeServer {
  /** The agents OpenCode has before any config: its built-ins, which exist when the plugin's setup runs. */
  builtIn: string[] = [];
  /** The agents OpenCode's config defines or changes; its own transform adds them, after the plugin's setup. */
  agents: FakeAgent[] = [];
  /** Agents the config disables, which its transform removes. */
  removed: string[] = [];
  /** Another plugin that insists on running last: applied after every registered transform. */
  alwaysLast: Transform | undefined;
  /** What `model.list()` answers; an Error is thrown instead. */
  models: unknown = [];
  /**
   * What `model.list()` answers once activation has ended, when that differs: OpenCode's provider plugins register
   * after every plugin's setup, so a list read before then lacks the providers its config defines.
   */
  modelsOnceActive: unknown;
  readonly streams: FakeStream[] = [];
  readonly emitted: { name: string; data: unknown }[] = [];
  reloads = 0;
  builds = 0;
  modelLists = 0;
  /** How often a plugin registered an agent transform, the first time included. */
  registrations = 0;
  disposals = 0;
  /** Set to make the next registrations or disposals of an agent transform fail. */
  transformFailure: string | undefined;
  disposeFailure: string | undefined;
  /** Set to make the next agent builds fail inside the editor. */
  editorFailure: string | undefined;
  subscribeFailure: string | undefined;
  emitFailure: string | undefined;
  reloadFailure: string | undefined;
  listFailure: string | undefined;
  /** Set to hold every `agent.list()` until it resolves, as a slow OpenCode does. */
  listGate: Promise<void> | undefined;
  handlers: Record<string, (input: unknown) => Promise<unknown>> = {};
  /** The sessions OpenCode has stored, by id: the agent and model each was created with or last switched to. */
  readonly sessions = new Map<
    string,
    { agent?: string; model?: FakeSessionModel }
  >();
  /** Every model switch a plugin asked for. */
  readonly switches: { sessionID: string; model: FakeSessionModel }[] = [];
  switchFailure: string | undefined;
  private readonly transforms: Registered[] = [];
  private readonly config: Registered = {
    run: (editor) => {
      for (const entry of structuredClone(this.agents)) {
        if (this.removed.includes(entry.id)) {
          editor.remove(entry.id);
          continue;
        }
        editor.update(entry.id, (edited) => {
          if (entry.model !== undefined) {
            edited.model = entry.model;
          }
          Object.assign(edited.request.body, entry.request.body);
        });
      }
    },
  };
  private readonly hooks = new Map<string, ((event: RequestEvent) => void)[]>();
  private built: Map<string, FakeAgent> | undefined;
  readonly directory: string;
  readonly options: unknown;

  constructor(directory: string, options?: unknown) {
    this.directory = directory;
    this.options = options;
  }

  /**
   * Ends the activation the plugin's setup was part of: OpenCode registers its config's agents and says its plugins
   * changed.
   */
  activate(given: { silent?: boolean } = {}): void {
    if (this.modelsOnceActive !== undefined) {
      this.models = this.modelsOnceActive;
    }
    const index = this.transforms.indexOf(this.config);
    if (index !== -1) {
      this.transforms.splice(index, 1);
    }
    this.transforms.push(this.config);
    this.built = undefined;
    if (given.silent !== true) {
      this.streams.at(-1)?.push({
        type: "plugin.updated",
        location: { directory: this.directory },
      });
    }
  }

  /** OpenCode's config changed its agents: it rebuilds them and says so. */
  agentsChanged(): void {
    this.built = undefined;
    this.streams.at(-1)?.push({
      type: "agent.updated",
      location: { directory: this.directory },
    });
  }

  /** The agents as OpenCode uses them, rebuilt if a reload discarded them. */
  current(): Map<string, FakeAgent> {
    if (this.built === undefined) {
      this.builds += 1;
      const agents = new Map(this.builtIn.map((id) => [id, agent(id)]));
      const failure = this.editorFailure;
      const fail = (): never => {
        throw new Error(failure);
      };
      const editor = {
        list: () => (failure === undefined ? [...agents.values()] : fail()),
        get: (id: string) => agents.get(id),
        update: (id: string, change: (agent: FakeAgent) => void) => {
          const edited = agents.get(id) ?? agent(id);
          agents.set(id, edited);
          change(edited);
        },
        remove: (id: string) => {
          agents.delete(id);
        },
      };
      for (const transform of [...this.transforms]) {
        transform.run(editor);
      }
      this.alwaysLast?.(editor);
      this.built = agents;
    }
    return this.built;
  }

  agentModel(id: string): string | undefined {
    const found = this.current().get(id)?.model;
    return found === undefined
      ? undefined
      : `${found.providerID}/${found.id}${found.variant === undefined ? "" : `#${found.variant}`}`;
  }

  /** Admits a prompt as OpenCode does once activation has ended: every `prompt` hook runs before the session does. */
  async prompt(): Promise<void> {
    for (const callback of this.hooks.get("prompt") ?? []) {
      // The plugin's prompt hook reads nothing from its event.
      await (callback as unknown as () => Promise<void> | void)();
    }
  }

  /** Runs a session hook as OpenCode does before a request, and returns the options the request goes out with. */
  request(
    hook: "context" | "compaction" | "generate" | "title",
    input: { agent?: string; model: string; options?: Record<string, unknown> },
  ): Record<string, unknown> {
    const separator = input.model.indexOf("/");
    const event: RequestEvent = {
      ...(input.agent === undefined ? {} : { agent: input.agent }),
      model: {
        providerID: input.model.slice(0, separator),
        id: input.model.slice(separator + 1),
      },
      options: structuredClone(input.options ?? {}),
    };
    for (const callback of this.hooks.get(hook) ?? []) {
      callback(event);
    }
    return event.options;
  }

  get stream(): FakeStream {
    return this.streams.at(-1)!;
  }

  context(): Plugin.Context {
    const context = {
      location: {
        directory: this.directory,
        project: { directory: this.directory },
      },
      options: this.options,
      model: {
        list: async () => {
          this.modelLists += 1;
          if (this.models instanceof Error) {
            throw this.models;
          }
          return this.models;
        },
      },
      agent: {
        transform: async (run: Transform) => {
          if (this.transformFailure !== undefined) {
            throw new Error(this.transformFailure);
          }
          const registered = { run };
          this.registrations += 1;
          this.transforms.push(registered);
          this.built = undefined;
          return {
            dispose: async () => {
              if (this.disposeFailure !== undefined) {
                throw new Error(this.disposeFailure);
              }
              this.disposals += 1;
              const index = this.transforms.indexOf(registered);
              if (index !== -1) {
                this.transforms.splice(index, 1);
                this.built = undefined;
              }
            },
          };
        },
        reload: async () => {
          if (this.reloadFailure !== undefined) {
            throw new Error(this.reloadFailure);
          }
          this.reloads += 1;
          this.built = undefined;
        },
        list: async () => {
          await this.listGate;
          if (this.listFailure !== undefined) {
            throw new Error(this.listFailure);
          }
          return { data: structuredClone([...this.current().values()]) };
        },
      },
      session: {
        hook: async (name: string, callback: (event: RequestEvent) => void) => {
          this.hooks.set(name, [...(this.hooks.get(name) ?? []), callback]);
        },
        get: async (input: { sessionID: string }) => {
          const session = this.sessions.get(input.sessionID);
          if (session === undefined) {
            throw new Error(`Session not found: ${input.sessionID}`);
          }
          return structuredClone({ id: input.sessionID, ...session });
        },
        // As OpenCode does: a switch to the model the session has, counting no variant as "default", is nothing.
        switchModel: async (input: {
          sessionID: string;
          model: FakeSessionModel;
        }) => {
          if (this.switchFailure !== undefined) {
            throw new Error(this.switchFailure);
          }
          const session = this.sessions.get(input.sessionID);
          if (session === undefined) {
            throw new Error(`Session not found: ${input.sessionID}`);
          }
          this.switches.push(structuredClone(input));
          session.model = structuredClone(input.model);
        },
      },
      event: {
        subscribe: (input: {
          types: readonly string[];
          signal: AbortSignal;
        }) => {
          if (this.subscribeFailure !== undefined) {
            throw new Error(this.subscribeFailure);
          }
          const stream = new FakeStream(input);
          this.streams.push(stream);
          return stream;
        },
      },
      rpc: {
        register: async (
          _definition: unknown,
          handlers: Record<string, (input: unknown) => Promise<unknown>>,
        ) => {
          this.handlers = handlers;
          return {
            events: {
              emit: async (name: string, data: unknown) => {
                if (this.emitFailure !== undefined) {
                  throw new Error(this.emitFailure);
                }
                this.emitted.push({ name, data });
              },
            },
          };
        },
      },
    };
    return context as unknown as Plugin.Context;
  }
}

interface TestContext {
  after: (fn: () => void | Promise<void>) => void;
}

/** A config directory, a state directory and a project of their own, so no test reads the machine's files. */
export async function temporaryProject(t: TestContext, models?: string) {
  const root = await mkdtemp(path.join(tmpdir(), "model-profiles-v2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const environment: NodeJS.ProcessEnv = {
    OPENCODE_CONFIG_DIR: path.join(root, "config"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
  };
  const directory = path.join(root, "project");
  await mkdir(environment.OPENCODE_CONFIG_DIR!, { recursive: true });
  await mkdir(directory, { recursive: true });
  const configFile = modelsFilePath(host, undefined, environment);
  if (models !== undefined) {
    await writeFile(configFile, models);
  }
  return { root, environment, directory, configFile };
}

/** Waits for what the plugin's background work brings about, rather than for a fixed time a slow machine may not meet. */
export async function eventually(
  condition: () => boolean,
  message: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(message);
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

export const pause = (milliseconds = 20) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export interface FakeToast {
  variant: string;
  title: string;
  message: string;
  duration: number;
}

export interface FakeSelect {
  title: string;
  options: { title: string; value: string; description?: string }[];
  current?: string;
  /** The footer actions the dialog offers, each with the key that triggers it. */
  actions?: { bind: string; title: string; onTrigger: () => void }[];
  /** Picks a row, as Enter on it does. */
  choose: (value: string) => void;
}

interface FakeCommand {
  id?: string;
  bind?: string;
  slash?: { name: string };
  enabled?: () => boolean;
  run: () => void;
}

interface RpcEvent {
  data: unknown;
  location?: { directory: string; workspaceID?: string };
}

interface RpcSubscription {
  name: string;
  push: (item: RpcEvent | Error | "end") => void;
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** The parts of OpenCode's TUI a plugin sees: one dialog at a time, toasts, key layers and the server's RPC. */
export class FakeTui {
  readonly toasts: FakeToast[] = [];
  readonly selects: FakeSelect[] = [];
  readonly sizes: string[] = [];
  readonly layers: { mode?: string; commands: FakeCommand[] }[] = [];
  readonly calls: { method: string; input: unknown; options: unknown }[] = [];
  /** The models the TUI has listed for the location; undefined until it has. */
  models: { providerID: string; id: string }[] | undefined;
  location: { directory: string; workspaceID?: string } | undefined;
  /** What the TUI shows: the home screen until a test opens a session. */
  route: { type: "home" } | { type: "session"; sessionID: string } = {
    type: "home",
  };
  /** The sessions the TUI has synced, with the model each stores. */
  readonly sessions = new Map<
    string,
    { model?: { providerID: string; id: string; variant?: string } }
  >();
  /** The model the prompt would send with: the session's own, or a choice the user has not sent yet. */
  selected:
    { providerID: string; modelID: string; variant?: string } | undefined;
  view: (input: unknown) => Promise<unknown> = async () => ({});
  select: (input: unknown) => Promise<unknown> = async () => ({});
  subscribeFailure: string | undefined;
  /** What `dialog.show` put on screen, until it closes. */
  shown: unknown;
  private open: { close: () => void } | undefined;
  /** How often the plugin opened a subscription to an RPC event. */
  subscriptions = 0;
  private readonly streams = new Set<RpcSubscription>();

  constructor(directory: string | undefined) {
    this.location = directory === undefined ? undefined : { directory };
  }

  get dialogOpen(): boolean {
    return this.open !== undefined;
  }

  /** Closes the dialog on screen, as Escape does and as OpenCode does before it shows another. */
  escape(): void {
    const closing = this.open;
    this.open = undefined;
    closing?.close();
  }

  /** Presses a key or runs a command; false when no enabled command takes it, so OpenCode handles the key itself. */
  press(key: string): boolean {
    for (const layer of this.layers) {
      for (const command of layer.commands) {
        if (
          (command.bind === key || command.id === key) &&
          (command.enabled?.() ?? true)
        ) {
          command.run();
          return true;
        }
      }
    }
    return false;
  }

  private async deliver(
    name: string,
    item: RpcEvent | Error | "end",
  ): Promise<void> {
    for (const stream of [...this.streams]) {
      if (stream.name === name) {
        stream.push(item);
      }
    }
    // The plugin reads its subscription in a loop of its own.
    await turn();
    await turn();
  }

  /** The server plugin emits an RPC event; without a directory it carries no location. */
  emit(
    name: string,
    data: unknown,
    directory?: string,
    workspaceID?: string,
  ): Promise<void> {
    return this.deliver(name, {
      data,
      ...(directory === undefined
        ? {}
        : {
            location: {
              directory,
              ...(workspaceID === undefined ? {} : { workspaceID }),
            },
          }),
    });
  }

  /** The event stream ends, as it does when OpenCode's server restarts. */
  endStreams(name: string): Promise<void> {
    return this.deliver(name, "end");
  }

  failStreams(name: string, message: string): Promise<void> {
    return this.deliver(name, new Error(message));
  }

  listenerCount(name: string): number {
    return [...this.streams].filter((stream) => stream.name === name).length;
  }

  context(): TuiPlugin.Context {
    const call =
      (method: "view" | "select") => (input: unknown, options: unknown) => {
        this.calls.push({ method, input, options });
        return this[method](input);
      };
    const context = {
      location: this.location,
      client: {
        rpc: () => ({
          view: call("view"),
          select: call("select"),
          events: {
            subscribe: (name: string, options: { signal: AbortSignal }) => {
              if (this.subscribeFailure !== undefined) {
                throw new Error(this.subscribeFailure);
              }
              this.subscriptions += 1;
              const { streams } = this;
              const { signal } = options;
              return {
                async *[Symbol.asyncIterator](): AsyncGenerator<RpcEvent> {
                  const queue: (RpcEvent | Error | "end")[] = [];
                  let wake: (() => void) | undefined;
                  const stream: RpcSubscription = {
                    name,
                    push: (item) => {
                      queue.push(item);
                      wake?.();
                    },
                  };
                  streams.add(stream);
                  signal.addEventListener("abort", () => wake?.(), {
                    once: true,
                  });
                  try {
                    for (;;) {
                      while (queue.length === 0 && !signal.aborted) {
                        await new Promise<void>((resolve) => {
                          wake = resolve;
                        });
                      }
                      if (signal.aborted) {
                        return;
                      }
                      const item = queue.shift()!;
                      if (item === "end") {
                        return;
                      }
                      if (item instanceof Error) {
                        throw item;
                      }
                      yield item;
                    }
                  } finally {
                    streams.delete(stream);
                  }
                },
              };
            },
          },
        }),
      },
      keymap: {
        layer: (factory: () => { mode?: string; commands: FakeCommand[] }) => {
          this.layers.push(factory());
        },
      },
      data: {
        session: {
          get: (sessionID: string) => this.sessions.get(sessionID),
        },
        location: { model: { list: () => this.models } },
      },
      ui: {
        router: { current: () => this.route },
        model: { current: () => this.selected },
        toast: {
          show: (toast: FakeToast) => {
            this.toasts.push(toast);
          },
        },
        dialog: {
          select: (input: Omit<FakeSelect, "choose">) =>
            new Promise<string | undefined>((resolve) => {
              this.escape();
              const opened = {
                close: () => {
                  resolve(undefined);
                },
              };
              this.open = opened;
              this.selects.push({
                ...input,
                choose: (value) => {
                  if (this.open === opened) {
                    this.open = undefined;
                    resolve(value);
                  }
                },
              });
            }),
          show: (render: () => unknown, onClose?: () => void) => {
            this.escape();
            this.shown = render();
            this.open = {
              close: () => {
                this.shown = undefined;
                onClose?.();
              },
            };
          },
          set: (input: { size: string }) => {
            this.sizes.push(input.size);
          },
          clear: () => {
            this.escape();
          },
        },
      },
    };
    return context as unknown as TuiPlugin.Context;
  }
}
