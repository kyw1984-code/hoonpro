/**
 * @mainplace/connector — what a managed site installs to expose GET|POST /api/mainplace.
 *
 * Site side:   import { createConnector, ConnectorFailure, assertVersion } from "@mainplace/connector";
 * Adapters:    "@mainplace/connector/next", "@mainplace/connector/vercel"
 * Hub side:    "@mainplace/connector/sign" (request signing, key generation)
 * Contract:    "@mainplace/connector/protocol"
 */
export * from "./protocol.js";
export type * from "./types.js";

export { createConnector, handleDiscovery, resolveConfig, DISCOVERY_HEADER, MAX_BODY_BYTES } from "./core.js";
export type { MainplaceConnector, ConnectorResult, DiscoveryResult } from "./core.js";
export { ConnectorFailure, assertVersion, isConnectorFailure } from "./errors.js";
export { createMemoryNonceStore } from "./nonce.js";
export type { MemoryNonceStoreOptions } from "./nonce.js";
export { findForbiddenFields, validateValues } from "./validate.js";
export type { ValidationDetails } from "./validate.js";
export type { AuthFailureReason } from "./auth.js";
export { CONNECTOR_VERSION } from "./version.js";
