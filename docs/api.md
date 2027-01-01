# Management API

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](usage.md)

The management client uses the operation names in the [official API schema](https://api.tailscale.com/api/v2?outputOpenapiSchema=true). The snapshot covers 93 operations on 60 paths. Use `operations` to enumerate names and `describe(name)` for HTTP methods, paths and parameters. `Inputs`, `Outputs` and `Schemas` expose the generated TypeScript contracts. Each operation accepts a single input object followed by optional request settings.

## Check a request offline

Use `operations NAME` to inspect required parameters and the shapes of fields in `body`. Pass a JSON object to `api NAME --dry-run` to run the same checks as the SDK. Both commands work offline with the bundled schema.

```sh
npm exec --offline -- tailscale-ts operations setDeviceName
printf '%s' '{"deviceId":"n1","body":{"name":"web"}}' |
  npm exec --offline -- tailscale-ts api setDeviceName --input - --dry-run
```

```json
{
  "dryRun": true,
  "operation": "setDeviceName",
  "method": "POST",
  "path": "/device/{deviceId}/name"
}
```

The preview keeps values local and prints the route template. The SDK checks required fields, types, enumerations, numeric bounds and string lengths before authentication. A `TypeError` identifies the field to correct, such as `body.name`. The server checks permissions, resource state and policy semantics when you send the request.

In TypeScript, `describe("setDeviceName").parameters.body` provides a copy of the input schema. Use the exported `InputSchema` type when building your own forms or tools.

## Authentication

```ts
import { TailscaleClient } from "tailscale-typescript";

const api = new TailscaleClient({
  oauth: {
    clientId: process.env.TS_CLIENT_ID!,
    clientSecret: process.env.TS_CLIENT_SECRET!,
  },
  tailnet: "-",
  timeoutMs: 15_000,
  retries: 2,
});
const response = await api.request("listTailnetDevices", {}, {
  signal: AbortSignal.timeout(5000),
});
console.log(response.status, response.data.devices?.length);
```

The default tailnet `-` selects the credential's tailnet. An operation can supply its own `tailnet`. The client accepts a bearer token string, a token provider called once per request, or OAuth client credentials with optional scopes. The client copies its configuration at construction. Use a token provider for rotating credentials. Concurrent callers share an OAuth exchange and can cancel independently. Supply an API root ending in `/api/v2` as `baseURL` for a compatible service.

The CLI reads `TS_API_TOKEN` or `TS_CLIENT_ID` and `TS_CLIENT_SECRET`. Use `TS_TAILNET` to choose the default tailnet. Pass operation arguments as JSON on stdin or with `--input FILE`.

```sh
printf '%s' '{"fields":"all","filters":{"isEphemeral":true}}' |
  npm exec --offline -- tailscale-ts api listTailnetDevices --input -
```

## Policy edits

`readPolicy()` returns HuJSON text with comments intact. Supply its ETag to `writePolicy` for optimistic concurrency. Review and validate the proposed policy before applying it.

```ts
const current = await api.readPolicy();
const next = current.data.replace("// staging", "// production");
if (current.etag && next !== current.data) {
  await api.validateAndTestPolicyFile({ body: next });
  await api.writePolicy(next, current.etag);
}
```

`getPolicyFile()` and `setPolicyFile()` provide JSON responses. For detailed policy inspection use `getPolicyFile({ details: true })`.

## Responses and retries

Named methods and `call(name, input)` return decoded data. `request(name, input)` also includes status, headers and ETag. The client generates static types from the snapshot and parses JSON at runtime. Validate application-specific invariants at the point of use.

GET requests retry HTTP 429, 502, 503 and 504 up to twice by default. `Retry-After` takes precedence over exponential backoff within the overall deadline. Writes run once. `TailscaleError` includes `status`, `operation`, `details` and an optional `retryAfterMs`. OAuth response errors use the operation `oauth`. A fresh exchange runs on the next request after a malformed token response. Treat error details and API responses containing credentials as sensitive.

`timeoutMs` covers token acquisition, retries and reading the response body. A timeout rejects the request with `TimeoutError`. Aborting a request stops the caller from waiting. A custom `fetch` must honor the supplied signal to stop its underlying work. A write that already reached the server may still take effect.

```ts
for await (const tailnet of api.organizationTailnets({ organization: "-", limit: 25 })) {
  console.log(tailnet.displayName);
}
```

The iterator follows the server's next-page cursor and detects repeated cursors. Pass `{ signal }` as the second argument to stop iteration even within a page.

## Refresh the contract

Run `npm run generate` for deterministic offline regeneration. To update, save the official YAML document locally, run `npm run generate -- /path/to/openapi.yaml` and review the changes to `spec/contract.json` and `src/generated.ts`. The snapshot records the source URL and SHA-256 digest. The generator keeps structural schema fields and operation metadata. Run `npm run check` after reviewing changes.
