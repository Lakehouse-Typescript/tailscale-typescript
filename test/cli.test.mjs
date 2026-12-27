import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function run(args, input) {
  const result = spawnSync(process.execPath, ["dist/cli.js", ...args], {
    env: { TS_TAILNET: "private-tailnet" },
    input,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

test("offline previews use the documented method and route without printing request values", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cli-input-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "params.json");
  const input = JSON.stringify({
    deviceId: "private-id",
    body: { name: "private-name" },
  });
  await writeFile(file, input);
  const operation = "setDeviceName";
  const description = JSON.parse(run(["operations", operation]).stdout);
  assert.deepEqual(description.parameters.body.required, ["name"]);
  for (const source of [file, "-"]) {
    const { status, stdout, stderr } = run(
      ["api", operation, "--dry-run", "--input", source],
      input,
    );
    assert.equal(status, 0, stderr);
    assert.equal(stderr, "");
    assert.deepEqual(JSON.parse(stdout), {
      dryRun: true,
      operation,
      method: description.method,
      path: "/device/{deviceId}/name",
    });
  }
  const preview = run(["api", "listTailnetDevices", "--dry-run"]);
  assert.equal(JSON.parse(preview.stdout).path, "/tailnet/{tailnet}/devices");
});

test("CLI rejects invalid input locally and keeps JSON values out of the diagnostic", () => {
  for (const [input, expected] of [
    ["private-value", /valid JSON/],
    ["[]", /JSON object/],
    ['{"deviceId":"private-value"}', /Missing parameter body/],
    [
      '{"deviceId":"a","body":{"authorized":"private-value"}}',
      /body.authorized.*boolean/,
    ],
  ]) {
    const result = run(
      ["api", "authorizeDevice", "--dry-run", "--input", "-"],
      input,
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /private-value/);
  }
});

test("CLI checks flags against the selected command", () => {
  for (const args of [
    ["status", "--dry-run"],
    ["operations", "--input", "-"],
    ["operations", "--binary", "unused"],
    ["api", "listUsers", "--socket", "unused"],
    ["api", "listUsers", "--input=", "--dry-run"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /applies to|Supply a path/);
    assert.equal(result.stdout, "");
  }
});
