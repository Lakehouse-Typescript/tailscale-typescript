import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { format } from "prettier";

const source = "https://api.tailscale.com/api/v2?outputOpenapiSchema=true";
const file = "spec/contract.json";
const json = JSON.stringify;
function schema(s) {
  if (!s) return {};
  const result = {};
  for (const key of [
    "type",
    "enum",
    "required",
    "$ref",
    "minimum",
    "maximum",
    "maxLength",
  ])
    if (key in s) result[key] = s[key];
  for (const key of ["allOf", "oneOf", "anyOf"])
    if (s[key]) result[key] = s[key].map(schema);
  if (s.properties)
    result.properties = Object.fromEntries(
      Object.entries(s.properties).map(([k, v]) => [k, schema(v)]),
    );
  for (const key of ["items", "additionalProperties"])
    if (s[key]) result[key] = schema(s[key]);
  return result;
}

function extract(raw) {
  const api = parse(raw);
  const resolve = (ref) =>
    ref.$ref
      ? ref.$ref
          .slice(2)
          .split("/")
          .reduce((v, k) => v[k], api)
      : ref;
  const methods = {};
  for (const [path, item] of Object.entries(api.paths)) {
    for (const [verb, op] of Object.entries(item)) {
      if (verb === "parameters") continue;
      if (!op.operationId || methods[op.operationId])
        throw new Error("Missing or duplicate operation on " + path);
      const params = [...(item.parameters ?? []), ...(op.parameters ?? [])]
        .map(resolve)
        .map((p) => ({
          name: p.name,
          in: p.in,
          required: p.required || undefined,
          schema: schema(p.schema),
        }));
      const response = resolve(
        Object.entries(op.responses).find(([k]) => k.startsWith("2"))[1],
      );
      const body = op.requestBody?.content;
      methods[op.operationId] = {
        verb: verb.toUpperCase(),
        path,
        params,
        body: body ? schema(body["application/json"].schema) : undefined,
        hujson: !!body?.["application/hujson"] || undefined,
        response: response.content
          ? schema(response.content["application/json"].schema)
          : undefined,
      };
    }
  }
  return {
    source,
    sha256: createHash("sha256").update(raw).digest("hex"),
    methods,
    schemas: Object.fromEntries(
      Object.entries(api.components.schemas).map(([k, v]) => [k, schema(v)]),
    ),
  };
}

if (process.argv[2]) {
  const raw = await readFile(process.argv[2], "utf8");
  await writeFile(file, json(extract(raw), null, 2) + "\n");
}
const { methods, schemas } = JSON.parse(await readFile(file, "utf8"));

function ts(s) {
  if (!s) return "void";
  if (s.$ref) return `Schemas[${json(s.$ref.split("/").at(-1))}]`;
  if (s.enum) return s.enum.map((x) => json(x)).join(" | ");
  if (s.anyOf || s.oneOf)
    return [...new Set((s.anyOf ?? s.oneOf).map(ts))].join(" | ");
  if (s.allOf) return s.allOf.map(ts).join(" & ");
  if (Array.isArray(s.type))
    return s.type.map((type) => ts({ ...s, type })).join(" | ");
  if (s.type === "array") return "Array<" + ts(s.items ?? {}) + ">";
  if (s.type === "object" || s.properties || s.additionalProperties) {
    const fields = Object.entries(s.properties ?? {}).map(
      ([k, v]) => json(k) + (s.required?.includes(k) ? "" : "?") + ": " + ts(v),
    );
    if (s.additionalProperties)
      fields.push("[key:string]:" + ts(s.additionalProperties));
    return fields.length
      ? "{" + fields.join(";") + "}"
      : "Record<string,unknown>";
  }
  if (s.type === "integer") return "number";
  if (!s.type) return "unknown";
  if (!["string", "number", "null", "boolean"].includes(s.type))
    throw Error(json(s));
  return s.type;
}
const inputs = [],
  outputs = [],
  routes = {};
for (const [id, o] of Object.entries(methods)) {
  const fields = [],
    query = [],
    required = [],
    headers = [],
    parameters = {};
  for (const p of o.params) {
    const name = p.name;
    if (name === "<field>=<value> filters") {
      const scalar = ["string", "boolean", "number"];
      parameters.filters = {
        type: "object",
        additionalProperties: {
          type: [...scalar, "array"],
          items: { type: scalar },
        },
      };
      fields.push(
        "filters?:Record<string,FilterValue | readonly FilterValue[]>",
      );
      continue;
    }
    if (name === "Accept") continue;
    const key = name === "If-Match" ? "ifMatch" : name;
    parameters[key] = p.schema;
    if (p.in === "query") query.push(key);
    if (p.in === "header") headers.push(key);
    const must = p.required && key !== "tailnet";
    if (must) required.push(key);
    fields.push(`${key}${must ? "" : "?"}:${ts(p.schema)}`);
  }
  if (o.body) {
    parameters.body =
      o.hujson && !o.body.oneOf?.some((s) => s.type === "string")
        ? { oneOf: [o.body, { type: "string" }] }
        : o.body;
    fields.push("body:" + ts(parameters.body));
    required.push("body");
  }
  inputs.push(`${id}:{${fields.join(";")}}`);
  outputs.push(`${id}:${ts(o.response)}`);
  routes[id] = {
    method: o.verb,
    path: o.path,
    query,
    required,
    headers,
    parameters,
    hujson: o.hujson,
    response: !!o.response,
  };
}
// Inline the request schemas so each operation description is self-contained.
function resolveRef(_, value) {
  if (!value?.$ref) return value;
  const target = schemas[value.$ref.split("/").at(-1)];
  if (!target) throw new Error("Unknown schema " + value.$ref);
  return target;
}
const out = `// Generated by npm run generate from spec/contract.json.
import type { InputSchema } from "./validation.js";
export type FilterValue=string|boolean|number;
export interface Schemas {${Object.entries(schemas)
  .map(([k, s]) => json(k) + ":" + ts(s))
  .join(";\n")}}
export interface Inputs {${inputs.join(";\n")}}
export interface Outputs {${outputs.join(";\n")}}
export type Operation=keyof Inputs;
export interface Route {method:string;path:string;query:readonly string[];required:readonly string[];headers:readonly string[];parameters:Record<string,InputSchema>;hujson?:boolean;response:boolean}
export const routes:Record<Operation,Route>=${json(routes, resolveRef)};
`;
await writeFile(
  "src/generated.ts",
  await format(out, { parser: "typescript" }),
);
