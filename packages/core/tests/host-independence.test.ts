import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";

const hostPackages =
  /^@(?:opencode-ai|opencode|kilocode|opentui)\/|^solid-js(?:\/|$)/;

/** The host types each plugin API's adapter may name; it is typed against the hosts that have that API. */
const adapters: Record<string, RegExp> = {
  // The OpenCode 1 plugin API, which Kilo CLI has.
  v1: /^@(?:kilocode|opentui)\//,
  // The OpenCode 2 plugin API.
  v2: /^@(?:opencode|opentui)\//,
};

interface Import {
  file: string;
  typeOnly: boolean;
  specifier: string;
}

async function importsOf(directory: string): Promise<Import[]> {
  const source = new URL(`../src/${directory}`, import.meta.url);
  const found: Import[] = [];
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) {
      continue;
    }
    const text = await readFile(new URL(entry.name, source), "utf8");
    assert.doesNotMatch(
      text,
      /\b(?:import|require)\(/,
      `${directory}${entry.name} loads a module at runtime`,
    );
    for (const [, kind, specifier] of text.matchAll(
      /^(?:import|export) (type )?[^;]*? from "([^"]+)";/gm,
    )) {
      found.push({
        file: `${directory}${entry.name}`,
        typeOnly: kind === "type ",
        specifier,
      });
    }
  }
  return found;
}

test("the core depends on no host package at runtime", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ) as { dependencies: Record<string, string> };
  assert.deepEqual(Object.keys(manifest.dependencies), ["jsonc-parser"]);
  for (const directory of ["", "v1/", "v2/"]) {
    for (const { file, typeOnly, specifier } of await importsOf(directory)) {
      if (hostPackages.test(specifier)) {
        assert.ok(typeOnly, `${file} imports ${specifier} at runtime`);
      }
    }
  }
});

test("the shared core names no host and neither plugin API's adapter", async () => {
  const entries = await readdir(new URL("../src/", import.meta.url), {
    withFileTypes: true,
  });
  assert.deepEqual(
    entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(),
    Object.keys(adapters),
  );
  for (const { file, specifier } of await importsOf("")) {
    assert.doesNotMatch(specifier, hostPackages, file);
    assert.doesNotMatch(specifier, /^\.\/v\d+\//, file);
  }
});

test("each plugin API's adapter takes its types from its own hosts and never reaches into the other adapter", async () => {
  for (const [name, allowed] of Object.entries(adapters)) {
    let typeImports = 0;
    for (const { file, specifier } of await importsOf(`${name}/`)) {
      if (hostPackages.test(specifier)) {
        assert.match(specifier, allowed, file);
        typeImports += 1;
      }
      // A relative import stays in the adapter's folder or goes up to the shared core.
      if (specifier.startsWith(".")) {
        assert.match(specifier, /^\.\.?\/[^/]+\.ts$/, file);
      }
    }
    assert.ok(typeImports > 0, `${name} takes its plugin types from a host`);
  }
});
