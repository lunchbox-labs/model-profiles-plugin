import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveNativeVersion, sameVersion } from "./native-version.ts";

/*
 * Loads the packed OpenCode package in a real OpenCode server and drives it through the server's HTTP API. The unit
 * tests run against fakes of OpenCode's plugin contexts; this is the check that the fakes match the host, above all
 * the order in which OpenCode applies its own config and the plugin's agent transform.
 */

const execute = promisify(execFile);
const npm = process.env.npm_execpath;
assert.ok(npm !== undefined, "Run native tests through npm");
const workspaceRoot = fileURLToPath(new URL("../", import.meta.url));
const packageName = "@lunchbox-labs/opencode-model-profiles";
const cliPackage = "@opencode/cli";
const password = "native-test-only";
const lane = process.env.OPENCODE_TEST_VERSION;

interface Listed<Entry> {
  data: Entry[];
}

interface NativeAgent {
  id: string;
  model?: { providerID: string; id: string; variant?: string };
  request?: { body?: Record<string, unknown> };
}

interface NativeSession {
  id: string;
  agent?: string;
  model?: { providerID: string; id: string; variant?: string };
}

interface NativeSelected {
  view: NativeView;
  error?: string;
  session?: unknown;
}

interface NativeView {
  report: {
    configFile: string;
    profile: string | null;
    notices: string[];
    refs: { ref: string; model?: string; agents: string[] }[];
  };
}

test(
  "OpenCode: the packed plugin applies refs to the config's agents, follows a pick, moves the session it was made in and reads an edited models.jsonc",
  { timeout: 600_000 },
  async (t) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "model-profiles-native-")),
    );
    let stopHost = async (): Promise<void> => {};
    t.after(async () => {
      await stopHost();
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    });
    // The host gets only what it needs to run, so nothing on the machine configures it or the plugin.
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (
        [
          "path",
          "systemroot",
          "windir",
          "comspec",
          "pathext",
          "programdata",
          "https_proxy",
          "http_proxy",
          "ssl_cert_file",
          "node_extra_ca_certs",
        ].includes(key.toLowerCase())
      ) {
        env[key] = value;
      }
    }
    Object.assign(env, {
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"),
      npm_config_cache: join(root, "npm-cache"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      XDG_CACHE_HOME: join(root, "cache"),
      OPENCODE_TEST_HOME: join(root, "home"),
      OPENCODE_DB: join(root, "db.sqlite"),
      OPENCODE_PASSWORD: password,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_FILEWATCHER: "true",
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
    });
    await mkdir(join(root, "home"), { recursive: true });
    const installEnv = {
      ...process.env,
      HOME: env.HOME,
      USERPROFILE: env.USERPROFILE,
      npm_config_cache: env.npm_config_cache,
    };
    const support = JSON.parse(
      await readFile(
        join(workspaceRoot, "packages/opencode/tests/opencode.json"),
        "utf8",
      ),
    ) as { range: string; floor: string };
    const version = await resolveNativeVersion({
      cliPackage,
      npm,
      range: support.range,
      floor: support.floor,
      cache: join(root, "metadata-cache"),
      env: installEnv,
      signal: t.signal,
      requested: lane === "floor" ? support.floor : lane,
    });
    t.diagnostic(
      `Native OpenCode ${version}; tested range=${support.range}; lane=${lane ?? "latest-compatible"}`,
    );
    const platformPackage =
      process.platform === "win32"
        ? "@opencode/cli-windows-x64"
        : "@opencode/cli-linux-x64";
    // The exact platform artifact goes into a fresh prefix. A missing artifact fails; an older host is never used.
    await execute(
      process.execPath,
      [
        npm,
        "install",
        "--prefix",
        join(root, "host"),
        "--no-audit",
        "--no-fund",
        `${platformPackage}@${version}`,
      ],
      { env: installEnv, timeout: 240_000, signal: t.signal },
    );
    const binary = join(
      root,
      "host/node_modules",
      platformPackage,
      "bin",
      process.platform === "win32" ? "opencode.exe" : "opencode",
    );
    const reported = (
      await execute(binary, ["--version"], {
        env,
        timeout: 30_000,
        signal: t.signal,
      })
    ).stdout.trim();
    // OpenCode 2 prints its name before the version, as in "opencode v2.4.3".
    const actual = /^opencode v(\d+\.\d+\.\d+)$/.exec(reported)?.[1];
    assert.ok(
      actual !== undefined && sameVersion(actual, version),
      `OpenCode --version printed ${JSON.stringify(reported)}, not ${version}`,
    );

    const packed = await execute(
      process.execPath,
      [
        npm,
        "pack",
        "--workspace",
        "packages/opencode",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        root,
      ],
      {
        cwd: workspaceRoot,
        env: installEnv,
        timeout: 60_000,
        signal: t.signal,
      },
    );
    const [{ filename }] = JSON.parse(packed.stdout) as { filename: string }[];
    const install = join(root, "installed");
    await execute(
      process.execPath,
      [
        npm,
        "install",
        "--prefix",
        install,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        join(root, filename),
      ],
      { env: installEnv, timeout: 240_000, signal: t.signal },
    );
    // OpenCode loads a local plugin from its package directory.
    const plugin = join(install, "node_modules", packageName);

    // One agent in each form OpenCode reads: an OpenCode 2 entry, an entry in its older `agent` map and a Markdown
    // agent in the older format, where `modelRef` is a key of its own.
    const project = join(root, "project");
    const shared = join(root, "config", "opencode");
    // The server runs in a directory of its own, where the models are listed, so the project's location starts only
    // when the test first asks about it, after models.jsonc is written.
    const probe = join(root, "probe");
    await mkdir(join(project, ".opencode/agents"), { recursive: true });
    await mkdir(shared, { recursive: true });
    await mkdir(probe, { recursive: true });
    await writeFile(
      join(shared, "opencode.jsonc"),
      JSON.stringify({
        plugins: [plugin],
        agents: {
          review: {
            description: "Reviews changes",
            mode: "subagent",
            request: { body: { modelRef: "coding" } },
          },
        },
      }),
    );
    await writeFile(
      join(project, "opencode.jsonc"),
      JSON.stringify({
        agent: {
          legacy: {
            description: "An agent in the older format",
            mode: "subagent",
            modelRef: "reasoning",
          },
        },
      }),
    );
    await writeFile(
      join(project, ".opencode/agents/notes.md"),
      "---\ndescription: Takes notes\nmode: subagent\nmodelRef: support\n---\nTake notes.\n",
    );

    let logs = "";
    let output = "";
    t.signal.throwIfAborted();
    const child = spawn(
      binary,
      ["serve", "--hostname", "127.0.0.1", "--port", "0"],
      {
        cwd: probe,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      },
    );
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      logs += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      logs += chunk.toString();
    });
    stopHost = async () => {
      if (
        child.pid === undefined ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        return;
      }
      const exited = once(child, "exit");
      if (process.platform === "win32") {
        await execute("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          timeout: 10_000,
        }).catch(() => undefined);
      } else {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // Already stopped.
        }
      }
      await Promise.race([exited, delay(5_000, undefined, { ref: false })]);
    };
    let url: string | undefined;
    for (let attempt = 0; attempt < 600 && url === undefined; attempt += 1) {
      t.signal.throwIfAborted();
      url = /server listening on (https?:\/\/\S+)/.exec(output)?.[1];
      if (url === undefined) {
        if (child.exitCode !== null) {
          throw new Error(`OpenCode exited: ${logs}`);
        }
        await delay(100);
      }
    }
    assert.ok(url !== undefined, `OpenCode did not start: ${logs}`);
    const base = url.replace(/\/$/, "");

    async function send(
      path: string,
      request: { method?: string; body?: unknown } = {},
      directory = project,
    ): Promise<{ ok: boolean; text: string }> {
      const response = await fetch(
        `${base}${path}?${new URLSearchParams({ "location[directory]": directory }).toString()}`,
        {
          method:
            request.method ?? (request.body === undefined ? "GET" : "POST"),
          headers: {
            "Content-Type": "application/json",
            Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
          },
          ...(request.body === undefined
            ? {}
            : { body: JSON.stringify(request.body) }),
          signal: AbortSignal.any([t.signal, AbortSignal.timeout(60_000)]),
        },
      ).catch((error: unknown) => {
        throw new Error(`Native request ${path} failed.\n${logs}`, {
          cause: error,
        });
      });
      return { ok: response.ok, text: await response.text() };
    }
    async function api(
      path: string,
      request: { method?: string; body?: unknown } = {},
      directory = project,
    ): Promise<unknown> {
      const { ok, text } = await send(path, request, directory);
      assert.ok(ok, `${path}: ${text}\n${logs}`);
      return text === "" ? undefined : (JSON.parse(text) as unknown);
    }
    const rpc = async <Output>(
      method: string,
      input: unknown = {},
    ): Promise<Output> =>
      (
        (await api(`/api/rpc/model-profiles/${method}`, {
          body: { input },
        })) as { output: Output }
      ).output;
    const agents = async (): Promise<Map<string, NativeAgent>> =>
      new Map(
        ((await api("/api/agent")) as Listed<NativeAgent>).data.map((entry) => [
          entry.id,
          entry,
        ]),
      );
    const modelOf = (
      entry: NativeAgent | NativeSession | undefined,
    ): string | undefined =>
      entry?.model === undefined
        ? undefined
        : `${entry.model.providerID}/${entry.model.id}`;
    /** What OpenCode says about its plugins, for a failure that may be the plugin's not loading. */
    const pluginState = async (): Promise<string> =>
      (
        await send("/api/plugin").catch((error: unknown) => ({
          ok: false,
          text: String(error),
        }))
      ).text;
    /** The plugin moves its transform behind OpenCode's own once activation has ended, so its effect is awaited. */
    async function eventually<Value>(
      read: () => Promise<Value>,
      settled: (value: Value) => boolean,
      description: string,
    ): Promise<Value> {
      let value = await read();
      for (let attempt = 0; attempt < 150 && !settled(value); attempt += 1) {
        t.signal.throwIfAborted();
        await delay(100);
        value = await read();
      }
      if (!settled(value)) {
        assert.fail(
          `${description}: ${JSON.stringify(value instanceof Map ? [...value] : value)}\nOpenCode's plugins: ${await pluginState()}\nServer output:\n${logs}`,
        );
      }
      return value;
    }

    // OpenCode answers requests while it is still activating a location's plugins, and its providers register
    // last. The plugin's `view` answers once activation has ended, so it is awaited before anything is read. When it
    // never answers, the failure shows what OpenCode says about its plugins and what the server printed.
    const viewPath = "/api/rpc/model-profiles/view";
    async function awaitView(directory: string): Promise<string> {
      let answer = await send(viewPath, { body: { input: {} } }, directory);
      for (let attempt = 0; attempt < 300 && !answer.ok; attempt += 1) {
        t.signal.throwIfAborted();
        await delay(100);
        answer = await send(viewPath, { body: { input: {} } }, directory);
      }
      if (!answer.ok) {
        assert.fail(
          `The plugin's RPC never answered in ${directory}: ${answer.text}\nOpenCode's plugins: ${await pluginState()}\nServer output:\n${logs}`,
        );
      }
      return answer.text;
    }
    await awaitView(probe);

    // A ref is applied only to a model OpenCode offers, and every ref applies while it offers none. So the refs
    // name models this host lists when it lists any, and made-up ones when it does not.
    const listModels = async (): Promise<string[]> =>
      (
        (await api("/api/model", {}, probe)) as Listed<{
          providerID: string;
          id: string;
        }>
      ).data.map((entry) => `${entry.providerID}/${entry.id}`);
    // A provider that loads its models late can still be on its way, so an empty list counts only once it has stayed
    // empty for a while.
    let listed = await listModels();
    for (let attempt = 0; attempt < 25 && listed.length === 0; attempt += 1) {
      t.signal.throwIfAborted();
      await delay(200);
      listed = await listModels();
    }
    t.diagnostic(`OpenCode lists ${listed.length} models`);
    assert.ok(
      listed.length !== 1,
      "The native check needs two models to tell profiles apart, or none",
    );
    const [alpha, beta, gamma] =
      listed.length === 0
        ? ["fixture/alpha", "fixture/beta", "fixture/gamma"]
        : [listed[0], listed[1], listed[2 % listed.length]];
    const modelsFile = (coding: string): string =>
      JSON.stringify({
        defaults: { coding: alpha, reasoning: beta, support: gamma },
        profiles: { alt: { coding } },
        builtins: { explore: "support" },
      });
    const modelsPath = join(shared, "models.jsonc");
    await writeFile(modelsPath, modelsFile(beta));

    // Nothing asks the plugin anything before the agents are read: OpenCode's own activation, and the check the
    // plugin runs after it, put each agent on its ref's model.
    const applied = await eventually(
      async () => {
        const answer = await send("/api/agent");
        return answer.ok
          ? new Map(
              (JSON.parse(answer.text) as Listed<NativeAgent>).data.map(
                (entry) => [entry.id, entry],
              ),
            )
          : new Map<string, NativeAgent>();
      },
      (current) =>
        modelOf(current.get("review")) === alpha &&
        modelOf(current.get("legacy")) === beta &&
        modelOf(current.get("notes")) === gamma &&
        modelOf(current.get("explore")) === gamma,
      "The agents did not get their refs' models without /model-config",
    );
    for (const id of ["review", "legacy", "notes", "explore"]) {
      assert.equal(
        Object.hasOwn(applied.get(id)?.request?.body ?? {}, "modelRef"),
        false,
        `${id} still declares modelRef`,
      );
    }

    // Both parts load from one `plugins` entry; the RPC contract is the server part's.
    const loaded = (
      JSON.parse(await awaitView(project)) as { output: NativeView }
    ).output;
    assert.equal(loaded.report.configFile, modelsPath);
    assert.deepEqual(loaded.report.notices, [], logs);
    assert.equal(loaded.report.profile, null);
    for (const [ref, users] of [
      ["coding", ["review"]],
      ["reasoning", ["legacy"]],
      ["support", ["explore", "notes"]],
    ] as const) {
      assert.deepEqual(
        [
          ...(loaded.report.refs.find((entry) => entry.ref === ref)?.agents ??
            []),
        ].sort(),
        [...users].sort(),
      );
    }

    // A pick is saved and applied by rebuilding OpenCode's agents.
    const picked = await rpc<NativeSelected>("select", { profile: "alt" });
    assert.equal(picked.error, undefined);
    assert.equal(picked.view.report.profile, "alt");
    assert.equal(modelOf((await agents()).get("review")), beta);
    assert.equal(modelOf((await agents()).get("legacy")), beta);

    // A session stores the model it runs on. One a profile put on its model follows a pick made in it; one on any
    // other model was put there by hand and keeps it.
    const modelRef = (name: string) => {
      const separator = name.indexOf("/");
      return {
        providerID: name.slice(0, separator),
        id: name.slice(separator + 1),
      };
    };
    const createSession = async (model: string): Promise<NativeSession> =>
      (
        (await api("/api/session", {
          body: {
            agent: "review",
            model: modelRef(model),
            location: { directory: project },
          },
        })) as { data: NativeSession }
      ).data;
    const sessionModel = async (id: string): Promise<string | undefined> =>
      modelOf(
        ((await api(`/api/session/${id}`)) as { data: NativeSession }).data,
      );
    const following = await createSession(beta);
    const second = await createSession(beta);
    assert.equal(await sessionModel(following.id), beta);
    const moved = await rpc<NativeSelected>("select", {
      profile: null,
      sessionID: following.id,
    });
    assert.equal(moved.error, undefined);
    assert.deepEqual(moved.session, { switched: alpha });
    await eventually(
      () => sessionModel(following.id),
      (current) => current === alpha,
      "The session did not follow the pick",
    );
    assert.equal(modelOf((await agents()).get("review")), alpha);
    assert.equal(await sessionModel(second.id), beta);
    // Picking the profile that is already current moves another session the old profile had put on its model.
    const again = await rpc<NativeSelected>("select", {
      profile: null,
      sessionID: second.id,
    });
    assert.deepEqual(again.session, { switched: alpha });
    await eventually(
      () => sessionModel(second.id),
      (current) => current === alpha,
      "The second session did not follow the pick",
    );
    // With three models to choose from, a session can be on one that neither selection gives its agent.
    const chosen =
      new Set([alpha, beta, gamma]).size === 3
        ? await createSession(gamma)
        : undefined;
    const back = await rpc<NativeSelected>("select", {
      profile: "alt",
      ...(chosen === undefined ? {} : { sessionID: chosen.id }),
    });
    assert.equal(back.view.report.profile, "alt");
    if (chosen !== undefined) {
      assert.deepEqual(back.session, { kept: gamma, agent: "review" });
      assert.equal(await sessionModel(chosen.id), gamma);
    }
    // The session that followed is not the one the second pick named, so it stays where the first one put it.
    assert.equal(await sessionModel(following.id), alpha);
    assert.equal(modelOf((await agents()).get("review")), beta);

    // An edited models.jsonc is read the next time the view is asked for.
    await writeFile(modelsPath, modelsFile(gamma));
    const edited = await rpc<NativeView>("view");
    assert.deepEqual(edited.report.notices, [], logs);
    assert.equal(modelOf((await agents()).get("review")), gamma);
  },
);
