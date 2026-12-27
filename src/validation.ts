type Kind =
  "string" | "boolean" | "number" | "integer" | "null" | "object" | "array";

/** The structural constraints present in the bundled request schemas. */
export interface InputSchema {
  type?: Kind | Kind[];
  enum?: string[];
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  items?: InputSchema;
  properties?: Record<string, InputSchema>;
  required?: string[];
  additionalProperties?: InputSchema;
  anyOf?: InputSchema[];
  oneOf?: InputSchema[];
  allOf?: InputSchema[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function matches(type: InputSchema["type"], value: unknown): boolean {
  if (type === undefined) return true;
  if (Array.isArray(type)) return type.some((t) => matches(t, value));
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
    case "number":
      return Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    default:
      return typeof value === type;
  }
}

// Report field paths and constraints. Request values can contain secrets.
function mismatch(
  schema: InputSchema,
  value: unknown,
  path: string,
): string | undefined {
  const choices = schema.anyOf ?? schema.oneOf;
  if (choices) {
    const errors = choices.map((s) => mismatch(s, value, path));
    const count = errors.filter((e) => e === undefined).length;
    if (!count || (schema.oneOf && count !== 1)) {
      const index = choices.findIndex((s) => matches(s.type, value));
      return (
        errors[index] ??
        `Invalid ${path}, expected ${choices.map((s) => s.type).join(" or ")}`
      );
    }
  }
  for (const part of schema.allOf ?? []) {
    const error = mismatch(part, value, path);
    if (error) return error;
  }
  const { type, minimum, maximum, maxLength } = schema;
  if (!matches(type, value))
    return `Invalid ${path}, expected ${Array.isArray(type) ? type.join(" or ") : type}`;
  if (typeof value === "number") {
    if (minimum !== undefined && value < minimum)
      return `${path} must be at least ${minimum}`;
    if (maximum !== undefined && value > maximum)
      return `${path} must be at most ${maximum}`;
  }
  if (typeof value === "string") {
    if (schema.enum && !schema.enum.includes(value))
      return schema.enum.length > 10
        ? `Invalid ${path}, expected a documented value`
        : `Invalid ${path}, expected one of ${schema.enum.join(", ")}`;
    if (
      maxLength !== undefined &&
      value.length > maxLength &&
      [...value].length > maxLength
    )
      return `${path} must have at most ${maxLength} characters`;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const error = mismatch(schema.items, value[i], `${path}[${i}]`);
      if (error) return error;
    }
  }
  if (isRecord(value)) {
    for (const key of schema.required ?? [])
      if (!Object.hasOwn(value, key)) return `Missing parameter ${path}.${key}`;
    if (schema.properties || schema.additionalProperties) {
      for (const [key, field] of Object.entries(value)) {
        const known =
          schema.properties && Object.hasOwn(schema.properties, key);
        const child = known
          ? schema.properties![key]
          : schema.additionalProperties;
        if (!child) continue;
        const error = mismatch(
          child,
          field,
          known ? `${path}.${key}` : `${path}[*]`,
        );
        if (error) return error;
      }
    }
  }
}

export function validate(schema: InputSchema, value: unknown, path: string) {
  const error = mismatch(schema, value, path);
  if (error) throw new TypeError(error);
}
