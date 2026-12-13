/** Pieces shared by the HTTP adapters. */
import { ERROR_HTTP_STATUS, PROTOCOL_VERSION } from "../protocol.js";
import type { ConnectorResponse } from "../protocol.js";
import type { Connector } from "../types.js";
import { DISCOVERY_HEADER, MAX_BODY_BYTES, handleDiscovery } from "../core.js";
import type { DiscoveryResult } from "../core.js";
import { CONNECTOR_VERSION } from "../version.js";

export { MAX_BODY_BYTES };

export const BASE_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  [DISCOVERY_HEADER]: CONNECTOR_VERSION,
};

/** Uses the connector's own discovery when it has one, else the env-based default. */
export function discoveryOf(connector: Connector): DiscoveryResult {
  const own = (connector as { discovery?: () => DiscoveryResult }).discovery;
  return typeof own === "function" ? own.call(connector) : handleDiscovery();
}

export function methodNotAllowed(): { status: number; headers: Record<string, string>; body: ConnectorResponse } {
  return {
    status: 405,
    headers: { ...BASE_HEADERS, allow: "GET, POST" },
    body: { ok: false, error: { code: "bad_request", message: "Method not allowed" }, protocol: PROTOCOL_VERSION },
  };
}

export function bodyTooLarge(): { status: number; body: ConnectorResponse } {
  return {
    status: ERROR_HTTP_STATUS.bad_request,
    body: { ok: false, error: { code: "bad_request", message: "Request body too large" }, protocol: PROTOCOL_VERSION },
  };
}
