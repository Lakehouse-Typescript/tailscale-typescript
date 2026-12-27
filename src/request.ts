import { routes, type Operation } from "./generated.js";
import { isRecord, validate } from "./validation.js";

function segment(value: unknown) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value === "." ||
    value === ".."
  )
    throw new TypeError("Expected a nonempty path segment");
  return encodeURIComponent(value);
}
function append(query: URLSearchParams, key: string, value: unknown) {
  if (value === undefined) return;
  for (const v of Array.isArray(value) ? value : [value])
    query.append(key, String(v));
}
function jsonValue(_key: string, value: unknown) {
  // JSON would silently turn these into null, which can clear a setting.
  if (typeof value === "number" && !Number.isFinite(value))
    throw new TypeError("Expected finite numbers in body");
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !isRecord(value)
  )
    throw new TypeError("Expected JSON objects and arrays in body");
  return value;
}
// Public descriptions are copies. Internal request plans only retain static
// route metadata, never a caller's tailnet, path values or credentials.
const plans = new Map<Operation, ReturnType<typeof compileRoute>>();
function compileRoute(id: Operation) {
  if (!Object.hasOwn(routes, id)) throw new TypeError("Unknown API operation");
  const route = routes[id];
  const parts = route.path.split(/\{(\w+)\}/);
  return { route, parts };
}
export function prepare(
  id: Operation,
  input: unknown,
  tailnet: string,
  raw: boolean,
) {
  let plan = plans.get(id);
  if (!plan) {
    plan = compileRoute(id);
    plans.set(id, plan);
  }
  const { route, parts } = plan;
  if (!isRecord(input)) throw new TypeError("Expected a parameter object");
  const params = { ...input };
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(route.parameters, key))
      throw new TypeError("Unexpected parameter " + key);
    if (key !== "body" && params[key] !== undefined)
      validate(route.parameters[key]!, params[key], key);
  }
  for (const key of route.required)
    if (params[key] == null) throw new TypeError("Missing parameter " + key);
  let path = parts[0]!;
  for (let i = 1; i < parts.length; i += 2) {
    const name = parts[i]!;
    path +=
      segment(name === "tailnet" ? (params.tailnet ?? tailnet) : params[name]) +
      parts[i + 1]!;
  }
  if (route.query.length || params.filters) {
    const query = new URLSearchParams();
    for (const name of route.query) append(query, name, params[name]);
    if (params.filters)
      for (const [key, value] of Object.entries(params.filters)) {
        if (!/^[a-zA-Z]\w*$/.test(key) || key === "fields")
          throw new TypeError("Invalid filter name");
        append(query, key, value);
      }
    if (query.size) path += "?" + query;
  }
  const headers = new Headers();
  if (!(id === "getPolicyFile" && params.details === true))
    headers.set("Accept", raw ? "application/hujson" : "application/json");
  if (typeof params.ifMatch === "string") {
    if (
      !params.ifMatch.trim() ||
      /[^\t\x20-\x7e\x80-\xff]/.test(params.ifMatch)
    )
      throw new TypeError("Expected a valid policy ETag");
    headers.set("If-Match", params.ifMatch);
  }
  let body: string | undefined;
  if (params.body !== undefined) {
    const hujson = route.hujson && typeof params.body === "string";
    headers.set(
      "Content-Type",
      hujson ? "application/hujson" : "application/json",
    );
    body = hujson
      ? String(params.body)
      : JSON.stringify(params.body, jsonValue);
    if (body === undefined)
      throw new TypeError("Expected a serializable request body");
    // Validate the wire representation, including toJSON and omitted fields.
    validate(route.parameters.body!, hujson ? body : JSON.parse(body), "body");
  }
  return { path, headers, body, route };
}
