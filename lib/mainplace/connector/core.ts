/**
 * Framework-free connector core: config -> auth -> manifest enforcement -> handlers.
 * Adapters (next, vercel) only translate HTTP to `handle()` / `discovery()`.
 */
import { CONNECTOR_OPS, ERROR_HTTP_STATUS, PROTOCOL_VERSION, TOKEN_ISSUER } from "./protocol.js";
import type {
  ActionDef,
  ConnectorErrorCode,
  ConnectorOp,
  ConnectorResponse,
  DiscoveryResponse,
  HealthReport,
  HealthStatus,
  Manifest,
  MetricPeriod,
  MetricsReport,
  MutationResult,
  ResourceDef,
  ResourceOp,
  SharedApplyResult,
} from "./protocol.js";
import type { Connector, ConnectorConfig, ConnectorDefinition, NonceStore, RequestContext, ResourceHandlers } from "./types.js";
import { authenticate, createRateLimiter, loadPublicKeys } from "./auth.js";
import { ConnectorFailure, isConnectorFailure } from "./errors.js";
import { createMemoryNonceStore } from "./nonce.js";
import { findForbiddenFields, validateValues } from "./validate.js";
import { CONNECTOR_VERSION } from "./version.js";

export const DISCOVERY_HEADER = "X-Mainplace-Connector";
/** Requests larger than this are rejected before any other work. */
export const MAX_BODY_BYTES = 1_000_000;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const METRIC_PERIODS: readonly MetricPeriod[] = ["day", "week", "month"];

export interface ConnectorResult {
  status: number;
  body: ConnectorResponse;
}

export interface DiscoveryResult {
  status: 200;
  headers: Record<string, string>;
  body: DiscoveryResponse;
}

/** What `createConnector` returns: the frozen `Connector` contract plus the discovery probe. */
export interface MainplaceConnector extends Connector {
  handle(input: { body: string; authorization: string | null }): Promise<ConnectorResult>;
  /** Unauthenticated `GET /api/mainplace`. */
  discovery(): DiscoveryResult;
  /** Full manifest as returned by the `manifest` op. */
  readonly manifest: Manifest;
}

type Env = Record<string, string | undefined>;

function readEnv(): Env {
  return typeof process !== "undefined" && process.env ? process.env : {};
}

function clean(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

/**
 * Resolves siteId and public keys. Explicit `config` wins field by field; anything
 * missing falls back to MAINPLACE_SITE_ID / MAINPLACE_PUBLIC_KEY / MAINPLACE_PUBLIC_KEY_NEXT.
 * Read on every request, so clearing the env vars cuts the hub off.
 */
export function resolveConfig(config?: Partial<ConnectorConfig>, env: Env = readEnv()): {
  siteId?: string;
  publicKeys: string[];
} {
  const siteId = clean(config?.siteId) ?? clean(env.MAINPLACE_SITE_ID);
  const publicKeys = (config?.publicKeys ?? [env.MAINPLACE_PUBLIC_KEY, env.MAINPLACE_PUBLIC_KEY_NEXT])
    .map((k) => clean(k ?? undefined))
    .filter((k): k is string => k !== undefined);
  return { siteId, publicKeys };
}

/**
 * Body and headers for the unauthenticated discovery GET. Usable without a connector
 * instance (e.g. a site that only wants to announce itself).
 */
export function handleDiscovery(config?: Partial<ConnectorConfig>): DiscoveryResult {
  const { siteId, publicKeys } = resolveConfig(config);
  const configured = Boolean(siteId) && publicKeys.length > 0;
  const body: DiscoveryResponse = {
    mainplace: true,
    protocol: PROTOCOL_VERSION,
    connector: CONNECTOR_VERSION,
    configured,
  };
  if (configured && siteId) body.siteId = siteId;
  return { status: 200, headers: { [DISCOVERY_HEADER]: CONNECTOR_VERSION }, body };
}

function ok<T>(data: T): ConnectorResult {
  return { status: 200, body: { ok: true, data, protocol: PROTOCOL_VERSION } };
}

const PUBLIC_MESSAGES: Partial<Record<ConnectorErrorCode, string>> = {
  unauthorized: "Unauthorized",
  replay: "Token already used",
  not_configured: "Connector is not configured",
  rate_limited: "Too many requests",
  internal: "Internal error",
};

function failure(code: ConnectorErrorCode, message?: string, details?: unknown): ConnectorResult {
  const error: { code: ConnectorErrorCode; message: string; details?: unknown } = {
    code,
    message: message ?? PUBLIC_MESSAGES[code] ?? code,
  };
  if (details !== undefined) error.details = details;
  return { status: ERROR_HTTP_STATUS[code] ?? 500, body: { ok: false, error, protocol: PROTOCOL_VERSION } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(req: Record<string, unknown>, key: string): string {
  const value = req[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ConnectorFailure("bad_request", `"${key}" must be a non-empty string`);
  }
  return value;
}

function optionalString(req: Record<string, unknown>, key: string): string | undefined {
  const value = req[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ConnectorFailure("bad_request", `"${key}" must be a string`);
  return value;
}

function requireRecord(req: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = req[key];
  if (!isRecord(value)) throw new ConnectorFailure("bad_request", `"${key}" must be an object`);
  return value;
}

const STATUS_RANK: Record<HealthStatus, number> = { ok: 0, warn: 1, down: 2 };

function worstStatus(statuses: HealthStatus[]): HealthStatus {
  return statuses.reduce<HealthStatus>((worst, s) => (STATUS_RANK[s] > STATUS_RANK[worst] ? s : worst), "ok");
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function createConnector(def: ConnectorDefinition): MainplaceConnector {
  const manifest: Manifest = { ...def.manifest, connector: CONNECTOR_VERSION, protocol: PROTOCOL_VERSION };
  const now = def.config?.now ?? Date.now;
  const nonceStore: NonceStore = def.config?.nonceStore ?? createMemoryNonceStore({ now });
  const allowRequest = createRateLimiter(def.config?.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE, now);

  function reportAuthFailure(reason: string) {
    try {
      def.config?.onAuthFailure?.(reason);
    } catch {
      // a logging hook must never change the response
    }
  }

  function resourceFor(req: Record<string, unknown>, op: ResourceOp): { def: ResourceDef; handlers: ResourceHandlers } {
    const key = requireString(req, "resource");
    const resource = manifest.resources.find((r) => r.key === key);
    if (!resource) throw new ConnectorFailure("forbidden", "Resource is not declared in the manifest");
    if (!resource.ops.includes(op)) {
      throw new ConnectorFailure("forbidden", `"${op}" is not declared for this resource`);
    }
    const handlers = def.resources?.[key];
    if (!handlers || typeof handlers[op] !== "function") {
      throw new ConnectorFailure("unsupported_op", `"${op}" is declared but not implemented`);
    }
    return { def: resource, handlers };
  }

  function assertWritable(resource: ResourceDef, values: Record<string, unknown>, mode: "create" | "partial") {
    const forbidden = findForbiddenFields(resource.fields, values);
    if (forbidden.length > 0) {
      throw new ConnectorFailure("forbidden", "Some fields are not writable", { fields: forbidden });
    }
    const invalid = validateValues(resource.fields, values, mode);
    if (invalid) throw new ConnectorFailure("validation", "Validation failed", invalid);
  }

  function withPropagation(result: MutationResult | undefined | null, resource: ResourceDef): MutationResult {
    const out: MutationResult = { ...(result ?? {}) };
    if (out.propagationSeconds === undefined && resource.propagationSeconds !== undefined) {
      out.propagationSeconds = resource.propagationSeconds;
    }
    return out;
  }

  async function dispatch(req: Record<string, unknown>, baseCtx: RequestContext): Promise<unknown> {
    const op = req.op as ConnectorOp;
    const changeId = () => requireString(req, "changeId");

    switch (op) {
      case "manifest":
        return manifest;

      case "health": {
        const checkedAt = new Date(now()).toISOString();
        if (!def.health) {
          const report: HealthReport = { status: "ok", checks: [], checkedAt };
          return report;
        }
        const result = await def.health(baseCtx);
        const checks = result.checks ?? [];
        const report: HealthReport = {
          status: result.status ?? worstStatus(checks.map((c) => c.status)),
          checks,
          checkedAt,
        };
        if (result.version !== undefined) report.version = result.version;
        return report;
      }

      case "metrics": {
        const period = (req.period ?? "day") as MetricPeriod;
        if (!METRIC_PERIODS.includes(period)) {
          throw new ConnectorFailure("bad_request", `"period" must be one of ${METRIC_PERIODS.join(", ")}`);
        }
        const collectedAt = new Date(now()).toISOString();
        if (!def.metrics) {
          const empty: MetricsReport = { period, values: [], attention: [], collectedAt };
          return empty;
        }
        const result = await def.metrics(period, baseCtx);
        const report: MetricsReport = {
          ...result,
          values: result.values ?? [],
          attention: result.attention ?? [],
          period,
          collectedAt,
        };
        return report;
      }

      case "resource.list": {
        const { handlers } = resourceFor(req, "list");
        let limit = DEFAULT_LIST_LIMIT;
        if (req.limit !== undefined && req.limit !== null) {
          if (typeof req.limit !== "number" || !Number.isInteger(req.limit) || req.limit < 1) {
            throw new ConnectorFailure("bad_request", '"limit" must be a positive integer');
          }
          limit = Math.min(req.limit, MAX_LIST_LIMIT);
        }
        const args: { cursor?: string; limit: number; query?: string } = { limit };
        const cursor = optionalString(req, "cursor");
        const query = optionalString(req, "query");
        if (cursor !== undefined) args.cursor = cursor;
        if (query !== undefined) args.query = query;
        return handlers.list!(args, baseCtx);
      }

      case "resource.get": {
        const { handlers } = resourceFor(req, "get");
        const record = await handlers.get!(requireString(req, "id"), baseCtx);
        if (!record) throw new ConnectorFailure("not_found", "Record not found");
        return record;
      }

      case "resource.create": {
        const { def: resource, handlers } = resourceFor(req, "create");
        const values = requireRecord(req, "values");
        const ctx = { ...baseCtx, changeId: changeId() };
        assertWritable(resource, values, "create");
        return withPropagation(await handlers.create!(values, ctx), resource);
      }

      case "resource.update": {
        const { def: resource, handlers } = resourceFor(req, "update");
        const id = requireString(req, "id");
        const values = requireRecord(req, "values");
        const baseVersion = requireString(req, "baseVersion");
        const ctx = { ...baseCtx, changeId: changeId() };
        if (Object.keys(values).length === 0) throw new ConnectorFailure("bad_request", '"values" is empty');
        assertWritable(resource, values, "partial");
        return withPropagation(await handlers.update!(id, values, baseVersion, ctx), resource);
      }

      case "resource.delete": {
        const { def: resource, handlers } = resourceFor(req, "delete");
        const id = requireString(req, "id");
        const baseVersion = requireString(req, "baseVersion");
        const ctx = { ...baseCtx, changeId: changeId() };
        return withPropagation(await handlers.delete!(id, baseVersion, ctx), resource);
      }

      case "action.run": {
        const key = requireString(req, "action");
        const action: ActionDef | undefined = manifest.actions.find((a) => a.key === key);
        if (!action) throw new ConnectorFailure("forbidden", "Action is not declared in the manifest");
        const handler = def.actions?.[key];
        if (typeof handler !== "function") {
          throw new ConnectorFailure("unsupported_op", "Action is declared but not implemented");
        }
        const params = req.params === undefined || req.params === null ? {} : requireRecord(req, "params");
        const ctx = { ...baseCtx, changeId: changeId() };
        if (action.params) {
          const invalid = validateValues(action.params, params, "create");
          if (invalid) throw new ConnectorFailure("validation", "Validation failed", invalid);
        }
        return (await handler(params, ctx)) ?? {};
      }

      case "shared.apply": {
        const key = requireString(req, "key");
        if (!manifest.shared.includes(key)) {
          throw new ConnectorFailure("forbidden", "Shared key is not declared in the manifest");
        }
        const handler = def.shared?.[key];
        if (typeof handler !== "function") {
          throw new ConnectorFailure("unsupported_op", "Shared key is declared but not implemented");
        }
        const version = req.version;
        if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
          throw new ConnectorFailure("bad_request", '"version" must be a non-negative integer');
        }
        if (!("value" in req)) throw new ConnectorFailure("bad_request", '"value" is required');
        const ctx = { ...baseCtx, changeId: changeId() };
        await handler(req.value, version, ctx);
        const result: SharedApplyResult = { key, appliedVersion: version };
        return result;
      }

      default:
        throw new ConnectorFailure("unsupported_op", "Unsupported op");
    }
  }

  async function handle(input: { body: string; authorization: string | null }): Promise<ConnectorResult> {
    try {
      // Emergency cut-off: with the env vars removed nothing below runs.
      const { siteId, publicKeys } = resolveConfig(def.config);
      if (!siteId || publicKeys.length === 0) return failure("not_configured");
      const keys = await loadPublicKeys(publicKeys);
      if (keys.length === 0) {
        reportAuthFailure("invalid_public_key");
        return failure("not_configured");
      }

      const rawBody = typeof input.body === "string" ? input.body : "";
      if (rawBody.length > MAX_BODY_BYTES || byteLength(rawBody) > MAX_BODY_BYTES) {
        return failure("bad_request", "Request body too large");
      }

      const auth = await authenticate({
        authorization: input.authorization,
        rawBody,
        siteId,
        keys,
        nonceStore,
        nowMs: now(),
      });
      if (auth.ok === false) {
        reportAuthFailure(auth.reason);
        return auth.code === "bad_request" ? failure("bad_request", "Body must be a JSON object with an op") : failure(auth.code);
      }

      // Counted after authentication so strangers cannot use the limit to lock the hub out.
      if (!allowRequest()) return failure("rate_limited");

      const { claims, request } = auth;
      if (!CONNECTOR_OPS.includes(request.op as ConnectorOp)) return failure("unsupported_op", "Unsupported op");

      const ctx: RequestContext = {
        operator: claims.sub,
        auditActor: `${TOKEN_ISSUER}:${claims.sub}`,
        jti: claims.jti,
      };
      return ok(await dispatch(request, ctx));
    } catch (err) {
      if (isConnectorFailure(err)) return failure(err.code, err.message, err.details);
      // Never put the cause in the response; the site's own logs get it.
      console.error("[mainplace] connector handler failed:", err);
      return failure("internal");
    }
  }

  return {
    handle,
    discovery: () => handleDiscovery(def.config),
    manifest,
  };
}
