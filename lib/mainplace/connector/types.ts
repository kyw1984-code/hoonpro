/**
 * Public API of @mainplace/connector — what a site author writes.
 *
 *   import { createConnector } from "@mainplace/connector";
 *   import { toNextRoute } from "@mainplace/connector/next";
 *
 *   const connector = createConnector({
 *     manifest: { site: { name: "앱 통합 관리" }, metrics: [...], resources: [...], actions: [], shared: [] },
 *     health: async () => ({ status: "ok", checks: [...] }),
 *     metrics: async (period) => ({ values: [...], attention: [...] }),
 *     resources: { goals: { list, get, update } },
 *     actions: { run_job: async (params, ctx) => ({ message: "started" }) },
 *     shared: { business_info: async (value, ctx) => { await saveBizInfo(value) } },
 *   });
 *   export const { GET, POST } = toNextRoute(connector);   // app/api/mainplace/route.ts
 *
 * Config comes from env by default (MAINPLACE_SITE_ID, MAINPLACE_PUBLIC_KEY[, MAINPLACE_PUBLIC_KEY_NEXT]),
 * or pass `config` explicitly (tests).
 */
import type {
  ActionResult,
  HealthCheck,
  HealthStatus,
  Manifest,
  MetricPeriod,
  MetricsReport,
  MutationResult,
  ResourceListResult,
  ResourceRecord,
  ConnectorErrorCode,
} from "./protocol.js";

/** Context passed to every handler. */
export interface RequestContext {
  /** Operator email from the token `sub`, or "system". */
  operator: string;
  /** Use this as the actor in the site's own audit log: `mainplace:<operator>`. */
  auditActor: string;
  /** Hub change id for mutations (idempotency key). */
  changeId?: string;
  jti: string;
}

export interface ResourceHandlers {
  list?: (args: { cursor?: string; limit: number; query?: string }, ctx: RequestContext) => Promise<ResourceListResult>;
  get?: (id: string, ctx: RequestContext) => Promise<ResourceRecord | null>;
  create?: (values: Record<string, unknown>, ctx: RequestContext) => Promise<MutationResult>;
  /**
   * Must check `baseVersion` against the current version and throw
   * `new ConnectorFailure("conflict", ..., currentRecord)` when they differ.
   * Use `assertVersion()` helper for the common case.
   */
  update?: (
    id: string,
    values: Record<string, unknown>,
    baseVersion: string,
    ctx: RequestContext,
  ) => Promise<MutationResult>;
  delete?: (id: string, baseVersion: string, ctx: RequestContext) => Promise<MutationResult>;
}

export interface ConnectorDefinition {
  /** `connector` and `protocol` are filled in by the package. */
  manifest: Omit<Manifest, "connector" | "protocol">;
  health?: (ctx: RequestContext) => Promise<{ status?: HealthStatus; version?: string; checks: HealthCheck[] }>;
  metrics?: (period: MetricPeriod, ctx: RequestContext) => Promise<Omit<MetricsReport, "period" | "collectedAt">>;
  resources?: Record<string, ResourceHandlers>;
  actions?: Record<string, (params: Record<string, unknown>, ctx: RequestContext) => Promise<ActionResult>>;
  shared?: Record<string, (value: unknown, version: number, ctx: RequestContext) => Promise<void>>;
  config?: Partial<ConnectorConfig>;
}

export interface ConnectorConfig {
  siteId: string;
  /** One or two SPKI PEM (or JWK JSON) Ed25519 public keys. Two allows key rotation without downtime. */
  publicKeys: string[];
  /** Replay cache. Default: in-memory LRU (per instance). Provide a shared store for multi-instance strictness. */
  nonceStore?: NonceStore;
  /** Max requests per minute per instance. Default 120. */
  rateLimitPerMinute?: number;
  /** Clock for tests. */
  now?: () => number;
  /** Called on auth failures (log them). */
  onAuthFailure?: (reason: string) => void;
}

export interface NonceStore {
  /** Returns false if the nonce was already seen. Must remember it for at least `ttlSeconds`. */
  checkAndRemember(jti: string, ttlSeconds: number): Promise<boolean>;
}

/** Framework-free handler: raw body + headers in, status + JSON out. Adapters wrap this. */
export interface Connector {
  handle(input: { body: string; authorization: string | null }): Promise<{ status: number; body: unknown }>;
}

/** Throw from a handler to return a typed error. */
export declare class ConnectorFailureShape extends Error {
  code: ConnectorErrorCode;
  details?: unknown;
}
