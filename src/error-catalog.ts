import { TailscaleError } from "./index.js";

export { TailscaleError } from "./index.js";
export { LocalError } from "./local/client.js";

/** Match TailscaleError and optionally narrow its HTTP status. */
export function isTailscaleError<Code extends TailscaleError["status"]>(
  error: unknown,
  status: Code,
  ...others: Code[]
): error is TailscaleError & { readonly status: Code };
export function isTailscaleError(
  error: unknown,
  ...statuses: TailscaleError["status"][]
): error is TailscaleError;
export function isTailscaleError(
  error: unknown,
  ...statuses: TailscaleError["status"][]
): error is TailscaleError {
  return (
    error instanceof TailscaleError &&
    (statuses.length === 0 || statuses.includes(error.status))
  );
}
