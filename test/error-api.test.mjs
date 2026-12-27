import assert from "node:assert/strict";
import { test } from "node:test";
import { TailscaleError, isTailscaleError } from "tailscale-typescript/errors";
import { isTailscaleError as fromRoot } from "tailscale-typescript";

test("TailscaleError matches by class and status", () => {
  assert.equal(fromRoot, isTailscaleError);
  const error = new TailscaleError("oauth", 429, {}, 1000);
  assert.equal(isTailscaleError(error, -1), false);
  assert.equal(isTailscaleError(error, -1, 429), true);
  assert.ok(isTailscaleError(error, 429));
  assert.ok(isTailscaleError(error));
  assert.equal(isTailscaleError({ status: 429 }), false);
  assert.equal(isTailscaleError(null), false);
});
