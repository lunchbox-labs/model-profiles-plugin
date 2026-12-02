import assert from "node:assert/strict";
import { test } from "node:test";
import { inRange, sameVersion } from "./native-version.ts";

test("a native lane accepts only releases of the supported minor line from its floor", () => {
  assert.equal(inRange("2.4.3", "2.4.x", "2.4.3"), true);
  assert.equal(inRange("2.4.10", "2.4.x", "2.4.3"), true);
  assert.equal(inRange("2.4.2", "2.4.x", "2.4.3"), false);
  assert.equal(inRange("2.5.0", "2.4.x", "2.4.3"), false);
  assert.equal(inRange("3.4.3", "2.4.x", "2.4.3"), false);
  // A prerelease is not a host the package supports.
  assert.equal(inRange("2.4.4-beta.1", "2.4.x", "2.4.3"), false);
  assert.throws(() => inRange("2.4.3", "^2.4.0", "2.4.3"), /range form/);
  assert.equal(sameVersion("2.4.3", "2.4.3"), true);
  assert.equal(sameVersion("2.4.3", "2.4.30"), false);
});
