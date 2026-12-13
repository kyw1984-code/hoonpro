import type { ConnectorErrorCode, ResourceRecord } from "./protocol.js";
import { ERROR_HTTP_STATUS } from "./protocol.js";

/**
 * Throw from a handler to return a typed protocol error.
 *
 *   throw new ConnectorFailure("not_found", "Goal not found");
 *   throw new ConnectorFailure("validation", "Invalid values", { fields: { price: "0 이상이어야 합니다" } });
 */
export class ConnectorFailure extends Error {
  readonly code: ConnectorErrorCode;
  readonly details?: unknown;

  constructor(code: ConnectorErrorCode, message?: string, details?: unknown) {
    super(message ?? code);
    this.name = "ConnectorFailure";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/**
 * True for a ConnectorFailure, including one thrown by another copy of this package
 * (duplicate installs break `instanceof`).
 */
export function isConnectorFailure(err: unknown): err is ConnectorFailure {
  if (err instanceof ConnectorFailure) return true;
  if (typeof err !== "object" || err === null) return false;
  const e = err as { name?: unknown; code?: unknown };
  return e.name === "ConnectorFailure" && typeof e.code === "string" && e.code in ERROR_HTTP_STATUS;
}

/**
 * Optimistic-concurrency check for update/delete handlers.
 * Throws `conflict` with the current record as details when the operator's
 * `baseVersion` is not the record's current version.
 */
export function assertVersion(current: ResourceRecord, baseVersion: string): void {
  if (current.version !== baseVersion) {
    throw new ConnectorFailure("conflict", "Record was changed since it was loaded", current);
  }
}
