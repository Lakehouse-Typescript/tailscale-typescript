import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  TailscaleClient,
  TailscaleError,
  describe,
  operations,
} from "../dist/index.js";

const contract = JSON.parse(
  await readFile(new URL("../spec/contract.json", import.meta.url)),
);
const fake = (fetch, options = {}) =>
  new TailscaleClient({ token: "test-token", fetch, ...options });

function example(schema, text = "test") {
  if (schema.$ref)
    return example(contract.schemas[schema.$ref.split("/").at(-1)], text);
  if (schema.enum) return schema.enum[0];
  if (schema.oneOf) return example(schema.oneOf[0]);
  if (schema.allOf)
    return Object.assign({}, ...schema.allOf.map((s) => example(s)));
  if (schema.type === "object")
    return Object.fromEntries(
      (schema.required ?? []).map((k) => [k, example(schema.properties[k])]),
    );
  if (schema.type === "array") return [example(schema.items)];
  if (schema.type === "boolean") return false;
  if (schema.type === "string") return text;
  assert.fail("Missing example for " + JSON.stringify(schema));
}

test("every operation dispatches to the documented verb and route", async () => {
  assert.equal(operations.length, 93);
  assert.deepEqual(
    [...operations].sort(),
    Object.keys(contract.methods).sort(),
  );
  for (const id of operations) {
    const op = contract.methods[id];
    const params = {};
    for (const p of op.params) {
      if (p.in === "path") params[p.name] = example(p.schema, "id /" + p.name);
      if (p.in === "query" && p.required) params[p.name] = example(p.schema);
    }
    if (op.body) params.body = example(op.body);
    let calls = 0;
    const client = fake(async (url, init) => {
      calls++;
      assert.equal(init.method, op.verb, id);
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers.get("authorization"), "Bearer test-token");
      const path = op.path.replace(/\{(\w+)\}/g, (_, k) =>
        encodeURIComponent(params[k]),
      );
      assert.equal(new URL(url).pathname, "/api/v2" + path, id);
      assert.equal(init.body, JSON.stringify(params.body), id);
      return op.response
        ? Response.json({ id })
        : new Response(null, { status: 204 });
    });
    const result = await client[id](params);
    assert.deepEqual(result, op.response ? { id } : undefined);
    assert.equal(calls, 1);
  }
});
test("device filters preserve duplicate values, false, and encoding", async () => {
  const client = fake(
    async (url) => {
      assert.equal(
        url,
        "https://api.tailscale.com/api/v2/tailnet/acme%40example.com/devices?fields=all&isEphemeral=false&tags=tag%3Adev&tags=tag%3Aweb",
      );
      return Response.json({ devices: [{ name: "web" }] });
    },
    { tailnet: "acme@example.com" },
  );
  assert.equal(
    (
      await client.listTailnetDevices({
        fields: "all",
        filters: { isEphemeral: false, tags: ["tag:dev", "tag:web"] },
      })
    ).devices[0].name,
    "web",
  );
});
test("policy edits preserve comments and require the supplied ETag", async () => {
  const policy = '{\n // preserved\n "groups": {},\n}';
  const client = fake(async (url, init) => {
    assert.equal(init.headers.get("Accept"), "application/hujson");
    if (init.method === "POST") {
      assert.equal(init.headers.get("If-Match"), '"version"');
      assert.equal(init.headers.get("Content-Type"), "application/hujson");
      assert.equal(init.body, policy);
    }
    return new Response(policy, { headers: { ETag: '"version"' } });
  });
  const v = await client.readPolicy();
  assert.equal((await client.writePolicy(v.data, v.etag)).data, policy);
  assert.throws(() => client.writePolicy(policy, ""), /ETag/);
});
test("real HTTP transport, concurrent OAuth, and refresh after unauthorized response", async (t) => {
  let exchanges = 0;
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/v2/oauth/token") {
      let fields = "";
      for await (const chunk of req) fields += chunk;
      assert.equal(new URLSearchParams(fields).get("client_secret"), "s+&");
      await delay(15);
      res.end(
        JSON.stringify({
          access_token: "token-" + ++exchanges,
          expires_in: 3600,
        }),
      );
    } else {
      assert.equal(req.headers.authorization, "Bearer token-" + exchanges);
      res.statusCode = req.url.endsWith("/deny") ? 401 : 200;
      res.end('{"devices":[]}');
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const client = new TailscaleClient({
    baseURL: "http://127.0.0.1:" + server.address().port + "/api/v2/",
    oauth: { clientId: "id", clientSecret: "s+&" },
  });
  await Promise.all(
    Array.from({ length: 8 }, () => client.listTailnetDevices()),
  );
  assert.equal(exchanges, 1);
  await assert.rejects(
    client.getDevice({ deviceId: "deny" }),
    (e) => e.status === 401,
  );
  await client.listTailnetDevices();
  assert.equal(exchanges, 2);
});
test("GET honors Retry-After while writes run once and preserve error data", async () => {
  let calls = 0;
  const api = fake(async () => {
    if (++calls === 2) return Response.json({ devices: [] });
    return Response.json(
      { message: "busy" },
      { status: 429, headers: { "retry-after": "0" } },
    );
  });
  await api.listTailnetDevices();
  await assert.rejects(
    api.setDeviceName({ deviceId: "id", body: { name: "app" } }),
    (e) =>
      e instanceof TailscaleError &&
      e.details.message === "busy" &&
      e.retryAfterMs === 0,
  );
  assert.equal(calls, 3);
});
test("invalid parameters fail before authentication", async () => {
  let calls = 0;
  const api = fake(() => assert.fail(), {
    token: () => {
      calls++;
      return "secret";
    },
  });
  for (const deviceId of ["", "..", ".", undefined])
    await assert.rejects(api.deleteDevice({ deviceId }), TypeError);
  await assert.rejects(api.call("constructor", {}), TypeError);
  await assert.rejects(api.setDeviceName({ deviceId: "valid" }), /body/);
  await assert.rejects(
    api.getDevice({ deviceId: "x", typo: true }),
    /Unexpected/,
  );
  assert.throws(() => fake(() => {}, { baseURL: "http://example.org" }));
  assert.throws(() =>
    fake(() => {}, { baseURL: "https://name:pass@example.org" }),
  );
  assert.throws(() => describe("toString"));
  assert.equal(calls, 0);
});
test("request constraints apply before authentication and keep input values private", async () => {
  let tokens = 0;
  const api = fake(() => assert.fail(), {
    token: () => {
      tokens++;
      return "test";
    },
  });
  const invalid = [
    ["deleteTailnet", null, /parameter object/],
    ["deleteTailnet", [], /parameter object/],
    ["deleteTailnet", new Date(), /parameter object/],
    ["deleteTailnet", { tailnet: null }, /tailnet/],
    ["listTailnetKeys", { all: [] }, /all.*boolean/],
    ["listTailnetDevices", { filters: false }, /filters/],
    ["listTailnetDevices", { filters: new Map() }, /filters/],
    ["listTailnetDevices", { filters: { age: [NaN] } }, /filters/],
    ["listTailnetDevices", { fields: "private-value" }, /fields.*all/],
    [
      "listConfigurationAuditLogs",
      { start: "a", end: "b", actor: "a" },
      /actor.*array/,
    ],
    [
      "listConfigurationAuditLogs",
      { start: "a", end: "b", event: ["private-value"] },
      /event\[0\]/,
    ],
    ["listOrganizationTailnets", { organization: "-", limit: 0 }, /limit.*1/],
    [
      "listOrganizationTailnets",
      { organization: "-", limit: 101 },
      /limit.*100/,
    ],
    [
      "listOrganizationTailnets",
      { organization: "-", limit: 2.5 },
      /limit.*integer/,
    ],
    ["disableLogStreaming", { logType: "private-value" }, /logType/],
    ["setPolicyFile", { body: {}, ifMatch: "   " }, /ETag/],
    [
      "setPolicyFile",
      { body: {}, ifMatch: "private-value\nsecond line" },
      /ETag/,
    ],
    [
      "updateTailnetSettings",
      { body: { devicesApprovalOn: Infinity } },
      /finite.*body/,
    ],
    [
      "batchUpdateCustomDevicePostureAttributes",
      { body: { nodes: { node: { key: NaN } } } },
      /finite.*body/,
    ],
    ["setSplitDns", { body: new Map() }, /JSON objects/],
    [
      "setDeviceName",
      { deviceId: "a", body: { name: undefined } },
      /body.name/,
    ],
    [
      "authorizeDevice",
      { deviceId: "a", body: { authorized: "private-value" } },
      /body.authorized.*boolean/,
    ],
    [
      "createUserInvites",
      { body: [{ role: "private-value" }] },
      /body\[0\].role/,
    ],
    [
      "createWebhook",
      { body: { endpointUrl: "private-value", subscriptions: [false] } },
      /subscriptions\[0\]/,
    ],
    [
      "createKey",
      {
        body: {
          capabilities: {
            devices: { create: { nodeAttributes: { test: 1.5 } } },
          },
        },
      },
      /nodeAttributes/,
    ],
    ["setSplitDns", { body: { "private-value": [false] } }, /body\[\*\]\[0\]/],
    [
      "updateService",
      { serviceName: "svc:test", body: { displayName: "🚀".repeat(65) } },
      /displayName.*64/,
    ],
    ["validateAndTestPolicyFile", { body: [{ src: false }] }, /body\[0\].src/],
  ];
  for (const [id, data, pattern] of invalid) {
    await assert.rejects(
      api.call(id, data),
      (error) => {
        assert.ok(error instanceof TypeError);
        assert.match(error.message, pattern);
        assert.doesNotMatch(error.message, /private-value/);
        return true;
      },
      id,
    );
  }
  assert.throws(() => api.writePolicy("{}", "  "), /ETag/);
  assert.equal(tokens, 0);
});
test("operation descriptions expose independent schemas and accept valid boundary inputs", async () => {
  const first = describe("listOrganizationTailnets");
  assert.deepEqual(first.parameters.limit, {
    type: "integer",
    minimum: 1,
    maximum: 100,
  });
  first.parameters.limit.maximum = 2;
  assert.equal(
    describe("listOrganizationTailnets").parameters.limit.maximum,
    100,
  );
  const api = fake(async () => Response.json({}));
  await api.listOrganizationTailnets({ organization: "-", limit: 100 });
  await api.updateService({
    serviceName: "svc:test",
    body: { displayName: "🚀".repeat(64) },
  });
  await api.updateTailnetSettings({
    body: { devicesApprovalOn: null, devicesKeyDurationDays: 1 },
  });
  await api.setSplitDns({
    body: { "mesh.test": null, "example.org": ["127.0.0.1"] },
  });
  await api.validateAndTestPolicyFile({
    body: [{ src: "group:test", srcPostureAttrs: { healthy: true } }],
  });
  await api.validateAndTestPolicyFile({ body: "{ // preserve\n}" });
  await api.batchUpdateCustomDevicePostureAttributes({
    body: { nodes: { test: { cpu: { value: 0.5 }, old: null } } },
  });
});
test("cancellation is isolated across shared OAuth lookups", async () => {
  let exchanges = 0;
  const api = new TailscaleClient({
    oauth: { clientId: "id", clientSecret: "test" },
    fetch: async (url) => {
      if (url.endsWith("/oauth/token")) {
        exchanges++;
        await delay(45);
        return Response.json({ access_token: "good", expires_in: 100 });
      }
      return Response.json({ devices: [] });
    },
  });
  const first = api.listTailnetDevices({}, { signal: AbortSignal.timeout(10) });
  const second = api.listTailnetDevices();
  await assert.rejects(first, (e) => e.name === "TimeoutError");
  assert.deepEqual(await second, { devices: [] });
  assert.equal(exchanges, 1);
});
test("malformed OAuth successes stay out of the cache and recover on the next call", async () => {
  const responses = [
    new Response("private-value"),
    Response.json(null),
    Response.json({ access_token: "private-value invalid", expires_in: 3600 }),
    Response.json({ access_token: "valid", expires_in: 3600 }),
  ];
  let exchanges = 0;
  const oauth = {
    clientId: "example",
    clientSecret: "test",
    scopes: ["devices:read"],
  };
  const api = new TailscaleClient({
    oauth,
    fetch: async (url, { body, headers }) => {
      if (url.endsWith("/oauth/token")) {
        assert.equal(body.get("scope"), "devices:read");
        return responses[exchanges++];
      }
      assert.equal(headers.get("authorization"), "Bearer valid");
      return Response.json({ devices: [] });
    },
  });
  oauth.scopes.push("other");
  for (let i = 0; i < 3; i++) {
    const results = await Promise.allSettled([
      api.listTailnetDevices(),
      api.listTailnetDevices(),
    ]);
    for (const { reason } of results) {
      assert.ok(reason instanceof TailscaleError);
      assert.equal(reason.operation, "oauth");
      assert.equal(reason.status, 200);
      assert.doesNotMatch(reason.details, /private-value/);
    }
    assert.equal(exchanges, i + 1);
  }
  await api.listTailnetDevices();
  await api.listTailnetDevices();
  assert.equal(exchanges, 4);
});
test("invalid client credentials and ambiguous base URLs fail locally", async () => {
  for (const oauth of [
    {},
    { clientId: "id", clientSecret: " " },
    { clientId: "id", clientSecret: "test", scopes: [false] },
  ])
    assert.throws(() => new TailscaleClient({ oauth }), TypeError);
  for (const token of ["", "with space", "with\nlinebreak", 42])
    assert.throws(() => new TailscaleClient({ token }), TypeError);
  for (const suffix of ["?", "#", "?x", "#x"])
    assert.throws(
      () =>
        new TailscaleClient({
          token: "test",
          baseURL: "https://example.org/api/v2" + suffix,
        }),
      TypeError,
    );
  const api = fake(() => assert.fail(), { token: () => null });
  await assert.rejects(api.listUsers(), /Invalid bearer token/);
});
test("an immediate retry starts a new OAuth exchange after abort or timeout", async () => {
  let exchanges = 0;
  const controller = new AbortController();
  const api = new TailscaleClient({
    oauth: { clientId: "id", clientSecret: "test" },
    timeoutMs: 30,
    fetch: async (url) => {
      if (!url.endsWith("/oauth/token")) return Response.json({ devices: [] });
      if (++exchanges <= 2) return new Promise(() => {});
      return Response.json({ access_token: "next", expires_in: 100 });
    },
  });
  const first = api.listTailnetDevices({}, { signal: controller.signal });
  controller.abort();
  const retry = api.listTailnetDevices();
  assert.equal(exchanges, 2);
  await assert.rejects(first, { name: "AbortError" });
  await assert.rejects(retry, { name: "TimeoutError" });
  assert.deepEqual(await api.listTailnetDevices(), { devices: [] });
  assert.equal(exchanges, 3);
});
test("cancellation wins even if a custom fetch ignores the signal", async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  const api = fake(() => pending.promise);
  const request = api.listTailnetDevices({}, { signal: controller.signal });
  const reason = new Error("stop waiting");
  controller.abort(reason);
  pending.resolve(Response.json({ devices: [] }));
  await assert.rejects(request, (error) => error === reason);
});
test("a deadline covers stalled success and error bodies without retrying", async () => {
  for (const status of [200, 503]) {
    let calls = 0;
    const api = fake(
      async () => {
        calls++;
        return new Response(new ReadableStream(), { status });
      },
      { timeoutMs: 20 },
    );
    await assert.rejects(api.listTailnetDevices(), { name: "TimeoutError" });
    assert.equal(calls, 1);
  }
});
test("a late token cannot dispatch a cancelled write", async () => {
  const pending = Promise.withResolvers();
  const controller = new AbortController();
  let calls = 0;
  const api = fake(
    async () => {
      calls++;
      return new Response(null, { status: 204 });
    },
    { token: () => pending.promise },
  );
  const request = api.deleteDevice(
    { deviceId: "test" },
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
  pending.resolve("late");
  await pending.promise;
  assert.equal(calls, 0);
});
test("cancelling pagination stops delivery inside the current page", async () => {
  const controller = new AbortController();
  const api = fake(async () =>
    Response.json({ tailnets: [{ id: "one" }, { id: "two" }] }),
  );
  const items = api.organizationTailnets(
    { organization: "-" },
    { signal: controller.signal },
  );
  assert.equal((await items.next()).value.id, "one");
  controller.abort();
  await assert.rejects(items.next(), { name: "AbortError" });
});
test("pagination stops on completion and detects repeated cursors", async () => {
  const api = fake(async (url) =>
    Response.json({
      tailnets: [{ id: new URL(url).searchParams.get("cursor") ?? "one" }],
      cursor: "two",
    }),
  );
  const seen = [];
  await assert.rejects(async () => {
    for await (const t of api.organizationTailnets({ organization: "-" }))
      seen.push(t.id);
  }, /Repeated/);
  assert.deepEqual(seen, ["one", "two"]);
  const final = fake(async () => Response.json({ tailnets: [{ id: "one" }] }));
  assert.deepEqual(
    await Array.fromAsync(final.organizationTailnets({ organization: "-" })),
    [{ id: "one" }],
  );
});
test("malformed success and plain-text failures yield typed errors", async () => {
  await assert.rejects(
    fake(async () => new Response("invalid")).listUsers(),
    (e) => e.status === 200 && e.operation === "listUsers",
  );
  await assert.rejects(
    fake(async () => new Response("denied", { status: 403 })).listUsers(),
    (e) => e.status === 403 && e.details === "denied",
  );
});

test("cached route plans isolate tailnets, headers, filters, and public descriptions", async () => {
  const calls = [];
  const fetch = async (url, { headers }) => {
    calls.push([url, headers.get("authorization")]);
    return Response.json({ devices: [] });
  };
  const a = new TailscaleClient({ tailnet: "A", token: "a", fetch });
  let token = "b";
  const b = new TailscaleClient({ tailnet: "B", token: () => token, fetch });
  await a.listTailnetDevices({ filters: { hostname: "first" } });
  const copy = describe("listTailnetDevices");
  copy.query.length = 0;
  copy.path = "/other";
  await b.listTailnetDevices({ fields: "all" });
  token = "next";
  await b.listTailnetDevices({ tailnet: "C / D" });
  await a.listTailnetDevices();
  assert.deepEqual(
    calls.map(([url, auth]) => [url.split("/tailnet/")[1], auth]),
    [
      ["A/devices?hostname=first", "Bearer a"],
      ["B/devices?fields=all", "Bearer b"],
      ["C%20%2F%20D/devices", "Bearer next"],
      ["A/devices", "Bearer a"],
    ],
  );
});
