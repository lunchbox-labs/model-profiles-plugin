import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const lock = JSON.parse(
  await readFile(
    new URL("../../../package-lock.json", import.meta.url),
    "utf8",
  ),
);
const manifest = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const workspace = "packages/opencode";

/** The lockfile entry Node resolves from this package: its own node_modules first, then the hoisted copy. */
const resolved = (name) =>
  lock.packages[`${workspace}/node_modules/${name}`] ??
  lock.packages[`node_modules/${name}`];

test("published package has no OpenCode engine gate and retains the Node requirement", () => {
  assert.equal(Object.hasOwn(manifest.engines, "opencode"), false);
  assert.equal(manifest.engines.node, ">=22.18.0");
  assert.equal(
    Object.hasOwn(lock.packages[workspace].engines, "opencode"),
    false,
  );
  assert.equal(lock.packages[workspace].engines.node, manifest.engines.node);
});

test("OpenCode build dependencies share one exact version within the supported host range", async () => {
  const support = JSON.parse(
    await readFile(new URL("./opencode.json", import.meta.url), "utf8"),
  );
  const plugin = manifest.devDependencies["@opencode/plugin"];
  const hostPackages = Object.keys(manifest.devDependencies).filter((name) =>
    name.startsWith("@opencode/"),
  );
  assert.deepEqual(hostPackages, ["@opencode/plugin", "@opencode/theme"]);
  for (const name of hostPackages) {
    assert.equal(manifest.devDependencies[name], plugin, name);
    assert.equal(resolved(name).version, plugin, name);
  }
  // The package is for OpenCode 2 only: nothing in the workspace installs
  // OpenCode 1's packages, which have another plugin API.
  assert.deepEqual(
    Object.keys(lock.packages).filter((entry) =>
      /node_modules\/(?:@opencode-ai\/|opencode-ai$)/.test(entry),
    ),
    [],
  );
  assert.match(plugin, /^\d+\.\d+\.\d+$/);
  const [major, minor, patch] = plugin.split(".").map(Number);
  const [floorMajor, floorMinor, floorPatch] = support.floor
    .split(".")
    .map(Number);
  assert.equal(`${major}.${minor}.x`, support.range);
  assert.ok(
    major === floorMajor && minor === floorMinor && patch >= floorPatch,
    `${plugin} is below the supported floor ${support.floor}`,
  );
});

test("TUI dev dependencies match the copies every supported OpenCode host loads", () => {
  // OpenCode 2.4.x gives a plugin's @opentui/* and solid-js imports its own
  // bundled copies (@opentui 0.9.9 and solid-js 1.9.17). Building against
  // newer releases would let code use APIs no supported host provides.
  for (const name of ["@opentui/core", "@opentui/keymap", "@opentui/solid"]) {
    assert.equal(manifest.devDependencies[name], "0.9.9", name);
    assert.equal(resolved(name).version, "0.9.9", name);
  }
  assert.equal(manifest.devDependencies["solid-js"], "1.9.17");
  assert.equal(resolved("solid-js").version, "1.9.17");
});

test("the core's OpenCode 2 adapter typechecks against the same OpenCode and TUI types as this package", async () => {
  const core = JSON.parse(
    await readFile(new URL("../../core/package.json", import.meta.url), "utf8"),
  );
  for (const [name, version] of Object.entries(manifest.devDependencies)) {
    assert.equal(core.devDependencies[name], version, name);
    assert.equal(
      lock.packages[`packages/core/node_modules/${name}`]?.version ??
        lock.packages[`node_modules/${name}`].version,
      resolved(name).version,
      name,
    );
  }
});

test("the package bundles the private core and depends on the core's runtime dependencies itself", async () => {
  const core = JSON.parse(
    await readFile(new URL("../../core/package.json", import.meta.url), "utf8"),
  );
  const coreName = "@lunchbox-labs/model-profiles-core";
  assert.equal(core.name, coreName);
  assert.equal(core.private, true);
  assert.equal(core.version, manifest.version);
  // The build inlines the core through the link npm makes for every
  // workspace package, so the published manifest never names it.
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    assert.equal(Object.hasOwn(manifest[field] ?? {}, coreName), false, field);
    assert.equal(
      Object.hasOwn(lock.packages[workspace][field] ?? {}, coreName),
      false,
      field,
    );
  }
  // The bundle imports the core's runtime dependencies, so the package
  // installs them, each at the core's range.
  assert.deepEqual(manifest.dependencies, core.dependencies);
  for (const [name, range] of Object.entries(manifest.dependencies)) {
    assert.match(range, /^[\^~]\d+\.\d+\.\d+$/, name);
    assert.equal(
      resolved(name).version.split(".")[0],
      range.slice(1).split(".")[0],
      name,
    );
  }
  // An optional peer pinned to a host range would block installs next to a
  // newer host, so neither the package nor the core names one.
  for (const field of ["peerDependencies", "peerDependenciesMeta"]) {
    assert.equal(Object.hasOwn(manifest, field), false, field);
    assert.equal(Object.hasOwn(core, field), false, field);
  }
});
