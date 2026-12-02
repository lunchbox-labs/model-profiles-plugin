import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  agentOnlyKeys,
  cacheDirectory,
  configurationDirectory,
  dataDirectory,
  modelsFilePath,
  parseModelsDocument,
  processProfile,
  stateDirectory,
} from "@lunchbox-labs/model-profiles-core";
import { host } from "../src/host.ts";

test("OpenCode's directories and profile override ignore Kilo's settings", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const environment = {
    KILO_CONFIG_DIR: path.join(root, "kilo-config"),
    KILO_MODEL_PROFILE: "kilo",
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
  };
  assert.equal(
    configurationDirectory(host, environment),
    path.join(environment.XDG_CONFIG_HOME, "opencode"),
  );
  assert.equal(processProfile(host, environment), undefined);
  // Kilo keeps using <data>/state once it exists; OpenCode does not.
  await mkdir(path.join(environment.XDG_DATA_HOME, "opencode", "state"), {
    recursive: true,
  });
  assert.notEqual(
    stateDirectory(host, environment),
    path.join(environment.XDG_DATA_HOME, "opencode", "state"),
  );
});

test("a configFile starting with ~ is in OpenCode's home directory", () => {
  const environment = {
    OPENCODE_CONFIG_DIR: path.resolve("/config/opencode"),
    OPENCODE_TEST_HOME: path.resolve("/test-home"),
    KILO_TEST_HOME: path.resolve("/kilo-home"),
  };
  assert.equal(
    modelsFilePath(host, { configFile: "~/models.jsonc" }, environment),
    path.resolve("/test-home/models.jsonc"),
  );
  assert.equal(
    modelsFilePath(host, { configFile: "models/work.jsonc" }, environment),
    path.resolve("/config/opencode/models/work.jsonc"),
  );
});

test("Kilo's agent names are not OpenCode built-ins", () => {
  const { document, notices } = parseModelsDocument(
    host,
    '{ "builtins": { "build": "coding", "code": "coding", "scout": "coding" } }',
    "models.jsonc",
  );
  assert.deepEqual(document.builtins, { build: "coding" });
  assert.equal(notices.length, 2);
});

test("the example names OpenCode's schema and parses without notices", async () => {
  const schema = JSON.parse(
    await readFile(new URL("../schema.json", import.meta.url), "utf8"),
  ) as { $id: string };
  assert.equal(
    schema.$id,
    "https://cdn.jsdelivr.net/npm/@lunchbox-labs/opencode-model-profiles/schema.json",
  );
  const example = await readFile(
    new URL("../examples/models.jsonc", import.meta.url),
    "utf8",
  );
  assert.ok(example.includes(`"$schema": "${schema.$id}"`));
  assert.deepEqual(
    parseModelsDocument(host, example, "models.jsonc").notices,
    [],
  );
});

test("OpenCode's XDG directories keep a stray line break, as OpenCode itself does", () => {
  const base = path.resolve("/xdg");
  assert.equal(
    configurationDirectory(host, { XDG_CONFIG_HOME: `${base}\n` }),
    path.join(`${base}\n`, "opencode"),
  );
  assert.equal(
    dataDirectory(host, { XDG_DATA_HOME: `${base}\r\n` }),
    path.join(`${base}\r\n`, "opencode"),
  );
  assert.equal(
    cacheDirectory(host, { XDG_CACHE_HOME: `${base}\r` }),
    path.join(`${base}\r`, "opencode"),
  );
  assert.equal(
    stateDirectory(host, { XDG_STATE_HOME: `${base}\n` }),
    path.join(`${base}\n`, "opencode"),
  );
});

test("a ref's model may carry its variant after #, as OpenCode writes model references", () => {
  const { document, notices } = parseModelsDocument(
    host,
    JSON.stringify({
      defaults: {
        inline: "openai/gpt-6#high",
        object: { model: "openrouter/openai/gpt-6#low" },
        explicit: { model: "openai/gpt-6#low", variant: "high" },
        plain: "openai/gpt-6",
        empty: "openai/gpt-6#",
        twice: "openai/gpt-6#a#b",
      },
    }),
    "models.jsonc",
  );
  assert.deepEqual(document.defaults, {
    inline: { model: "openai/gpt-6", variant: "high" },
    object: { model: "openrouter/openai/gpt-6", variant: "low" },
    explicit: { model: "openai/gpt-6", variant: "high" },
    plain: { model: "openai/gpt-6" },
  });
  assert.deepEqual(notices, [
    'defaults.empty is not "provider/model", "provider/model#variant" or an object with such a "model"; skipped.',
    'defaults.twice is not "provider/model", "provider/model#variant" or an object with such a "model"; skipped.',
  ]);
});

test("schema.json accepts the model references the loader does", async () => {
  const schema = JSON.parse(
    await readFile(new URL("../schema.json", import.meta.url), "utf8"),
  ) as { $defs: { modelIdentifier: { pattern: string } } };
  const pattern = new RegExp(schema.$defs.modelIdentifier.pattern);
  for (const model of [
    "openai/gpt-6",
    "openai/gpt-6#high",
    "openrouter/anthropic/claude-opus#low",
    "openai/gpt-6#",
    "openai/gpt-6#high#low",
    "gpt-6",
    "/gpt-6",
    "openai/gpt 6",
  ]) {
    const { document } = parseModelsDocument(
      host,
      JSON.stringify({ defaults: { ref: model } }),
      "models.jsonc",
    );
    assert.equal(
      pattern.test(model),
      Object.hasOwn(document.defaults, "ref"),
      model,
    );
  }
});

test("a ref leaves out OpenCode 2's agent keys as well as OpenCode 1's, and schema.json rejects the same keys", async () => {
  const { document, notices } = parseModelsDocument(
    host,
    JSON.stringify({
      defaults: {
        coding: {
          model: "openai/gpt-6",
          system: "Be brief.",
          permissions: [],
          prompt: "Be brief.",
          reasoningEffort: "high",
        },
      },
    }),
    "models.jsonc",
  );
  assert.deepEqual(document.defaults.coding, {
    model: "openai/gpt-6",
    options: { reasoningEffort: "high" },
  });
  assert.deepEqual(notices, [
    "defaults.coding.system configures the agent, not its model; it is left out.",
    "defaults.coding.permissions configures the agent, not its model; it is left out.",
    "defaults.coding.prompt configures the agent, not its model; it is left out.",
  ]);
  const schema = JSON.parse(
    await readFile(new URL("../schema.json", import.meta.url), "utf8"),
  ) as {
    properties: { builtins: { properties: Record<string, unknown> } };
    $defs: {
      refs: {
        additionalProperties: {
          oneOf: [unknown, { properties: Record<string, unknown> }];
        };
      };
    };
  };
  const properties = schema.$defs.refs.additionalProperties.oneOf[1].properties;
  assert.deepEqual(
    Object.keys(properties)
      .filter((key) => properties[key] === false)
      .sort(),
    [...agentOnlyKeys, ...(host.agentOnlyKeys ?? [])].sort(),
  );
  assert.deepEqual(
    Object.keys(schema.properties.builtins.properties).sort(),
    [...host.builtInAgents].sort(),
  );
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ) as { name: string };
  assert.equal(host.packageName, manifest.name);
});
