/**
 * Mainplace connector protocol v1 — the contract between the hub and every site.
 *
 * This file is the single source of truth. The hub imports these types from
 * `@mainplace/connector/protocol`; sites get them through the connector package.
 * Non-TypeScript sites implement the same JSON shapes (see docs/connector-spec.md).
 *
 * Transport: every call is `POST <siteUrl>/api/mainplace` with
 *   Authorization: Bearer <hub-signed JWT>   (see HubTokenClaims)
 *   Content-Type: application/json
 *   body: ConnectorRequest
 * The response body is always ConnectorResponse (HTTP 200 for ok:true, 4xx/5xx with ok:false).
 */

export const PROTOCOL_VERSION = "1.0.0";
export const CONNECTOR_PATH = "/api/mainplace";
/** Token lifetime the hub uses and the maximum a site accepts. */
export const TOKEN_TTL_SECONDS = 60;
/** Clock skew a site tolerates when checking exp/iat. */
export const CLOCK_SKEW_SECONDS = 10;
/** JWT signing algorithm (Ed25519). */
export const TOKEN_ALG = "EdDSA";
export const TOKEN_ISSUER = "mainplace";

// ---------------------------------------------------------------------------
// Discovery probe (unauthenticated)
// ---------------------------------------------------------------------------

/**
 * `GET /api/mainplace` with no auth returns this, even before the site is configured.
 * The hub uses it to discover new projects that ship a connector ("연결 대기") and to
 * see whether env vars are in place. It reveals nothing beyond "a connector exists".
 * Response header: `X-Mainplace-Connector: <connector version>`.
 */
export interface DiscoveryResponse {
  mainplace: true;
  protocol: string;
  connector: string;
  /** true when MAINPLACE_SITE_ID and MAINPLACE_PUBLIC_KEY are set. */
  configured: boolean;
  /** Echoes MAINPLACE_SITE_ID when configured, so the hub can match it to its registry. */
  siteId?: string;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/** Claims of the JWT the hub attaches to every request. */
export interface HubTokenClaims {
  iss: typeof TOKEN_ISSUER;
  /** Audience = the target site's MAINPLACE_SITE_ID. A token for site A is rejected by site B. */
  aud: string;
  /** Issued-at / expiry, seconds since epoch. exp - iat <= TOKEN_TTL_SECONDS. */
  iat: number;
  exp: number;
  /** One-time nonce (random, >= 16 bytes base64url). Sites reject a repeated jti within its lifetime. */
  jti: string;
  /** Operator who caused the request, e.g. "owner@example.com", or "system" for scheduled jobs. */
  sub: string;
  /** base64url(SHA-256(raw request body)). Binds the token to this exact body. */
  bh: string;
  /** The op in the body, duplicated so a site can reject before parsing. */
  op: ConnectorOp;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export type ConnectorOp =
  | "manifest"
  | "health"
  | "metrics"
  | "resource.list"
  | "resource.get"
  | "resource.create"
  | "resource.update"
  | "resource.delete"
  | "action.run"
  | "shared.apply";

export const CONNECTOR_OPS: readonly ConnectorOp[] = [
  "manifest",
  "health",
  "metrics",
  "resource.list",
  "resource.get",
  "resource.create",
  "resource.update",
  "resource.delete",
  "action.run",
  "shared.apply",
] as const;

export type ConnectorRequest =
  | { op: "manifest" }
  | { op: "health" }
  | { op: "metrics"; period?: MetricPeriod }
  | { op: "resource.list"; resource: string; cursor?: string; limit?: number; query?: string }
  | { op: "resource.get"; resource: string; id: string }
  | { op: "resource.create"; resource: string; values: Record<string, unknown>; changeId: string }
  | {
      op: "resource.update";
      resource: string;
      id: string;
      /** Only the fields being changed. */
      values: Record<string, unknown>;
      /** Version the operator saw. Site rejects with `conflict` if the current version differs. */
      baseVersion: string;
      /** Hub change id, for idempotency and the site's own audit log. */
      changeId: string;
    }
  | { op: "resource.delete"; resource: string; id: string; baseVersion: string; changeId: string }
  | { op: "action.run"; action: string; params?: Record<string, unknown>; changeId: string }
  | { op: "shared.apply"; key: string; value: unknown; version: number; changeId: string };

export type MetricPeriod = "day" | "week" | "month";

export type ConnectorResponse<T = unknown> =
  | { ok: true; data: T; protocol: string }
  | { ok: false; error: ConnectorError; protocol: string };

export interface ConnectorError {
  code: ConnectorErrorCode;
  message: string;
  /** For `conflict`: the current record so the hub can show both sides. For `validation`: per-field messages. */
  details?: unknown;
}

export type ConnectorErrorCode =
  | "unauthorized" // missing/invalid/expired token, wrong audience, body hash mismatch (401)
  | "replay" // jti already used (401)
  | "not_configured" // site has no MAINPLACE_PUBLIC_KEY / SITE_ID (503) — emergency cut-off state
  | "bad_request" // malformed body (400)
  | "unsupported_op" // op not implemented / not declared in manifest (400)
  | "not_found" // resource/action/record does not exist (404)
  | "forbidden" // op on a field/resource not declared writable (403)
  | "validation" // site validation rejected values (422)
  | "conflict" // baseVersion mismatch (409)
  | "rate_limited" // (429)
  | "internal"; // (500)

export const ERROR_HTTP_STATUS: Record<ConnectorErrorCode, number> = {
  unauthorized: 401,
  replay: 401,
  not_configured: 503,
  bad_request: 400,
  unsupported_op: 400,
  not_found: 404,
  forbidden: 403,
  validation: 422,
  conflict: 409,
  rate_limited: 429,
  internal: 500,
};

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

export type RiskLevel = "low" | "medium" | "high";

export interface Manifest {
  site: { name: string; adminUrl?: string; description?: string };
  /** Connector package / implementation version (semver). */
  connector: string;
  /** Protocol version implemented. */
  protocol: string;
  metrics: MetricDef[];
  resources: ResourceDef[];
  actions: ActionDef[];
  /** Shared keys this site accepts via shared.apply, e.g. ["business_info"]. */
  shared: string[];
}

export interface MetricDef {
  key: string;
  label: string;
  unit?: string; // "KRW", "건", "%", ...
  /** Shown on the home card (max ~3 per site). */
  primary?: boolean;
  description?: string;
}

export type FieldType =
  | "text"
  | "textarea"
  | "number"
  | "money"
  | "boolean"
  | "select"
  | "multiselect"
  | "date"
  | "datetime"
  | "month"
  | "url"
  | "image"
  | "email"
  | "emails"
  | "json";

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  readonly?: boolean;
  required?: boolean;
  options?: string[] | { value: string; label: string }[];
  min?: number;
  max?: number;
  maxLength?: number;
  pattern?: string;
  help?: string;
}

export type ResourceOp = "list" | "get" | "create" | "update" | "delete";

export interface ResourceDef {
  key: string;
  label: string;
  risk: RiskLevel;
  ops: ResourceOp[];
  fields: FieldDef[];
  /** Field shown as the row title in lists. Defaults to the first field. */
  titleField?: string;
  /** Approximate seconds before a change is visible on the public site (caches). */
  propagationSeconds?: number;
}

export interface ActionDef {
  key: string;
  label: string;
  risk: RiskLevel;
  params?: FieldDef[];
  description?: string;
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

export type HealthStatus = "ok" | "warn" | "down";

export interface HealthReport {
  status: HealthStatus;
  /** Deployed version: git sha or package version. */
  version?: string;
  checks: HealthCheck[];
  checkedAt: string; // ISO
}

export interface HealthCheck {
  key: string; // "db", "cron.daily", "volta", "cert"
  label: string;
  status: HealthStatus;
  message?: string;
  /** e.g. last successful run of a scheduled job. */
  lastSuccessAt?: string;
  /** e.g. certificate expiry. */
  expiresAt?: string;
}

export interface MetricsReport {
  period: MetricPeriod;
  values: MetricValue[];
  attention: AttentionItem[];
  /** Date the data is "as of" (sites often lag a day). */
  asOf?: string;
  collectedAt: string;
}

export interface MetricValue {
  key: string; // must match a MetricDef.key
  value: number | null;
  unit?: string;
  /** Optional comparison value for the previous period. */
  previous?: number | null;
}

export type AttentionSeverity = "info" | "normal" | "high" | "urgent";

export interface AttentionItem {
  /** Stable key so the hub can track first-seen / resolved, e.g. "refund_pending". */
  key: string;
  title: string;
  count: number;
  severity: AttentionSeverity;
  /** Deep link into the site's own admin UI. */
  url?: string;
}

export interface ResourceRecord {
  id: string;
  /** Opaque version token (updated_at, row version, hash). Used for optimistic concurrency. */
  version: string;
  values: Record<string, unknown>;
}

export interface ResourceListResult {
  items: ResourceRecord[];
  nextCursor?: string;
}

export interface MutationResult {
  record?: ResourceRecord;
  /** Seconds until the change is publicly visible (cache), if known. */
  propagationSeconds?: number;
}

export interface ActionResult {
  message?: string;
  output?: unknown;
}

export interface SharedApplyResult {
  key: string;
  appliedVersion: number;
}

/** Shared-data value shapes the hub owns. */
export interface BusinessInfo {
  name: string; // 상호
  ceo: string; // 대표자
  regNo: string; // 사업자등록번호 000-00-00000
  mailOrderNo?: string; // 통신판매업 신고번호
  address: string;
  phone?: string;
  email?: string;
  privacyOfficer?: string;
}

export interface SharedValueMap {
  business_info: BusinessInfo;
  global_notice: { enabled: boolean; message: string; level: "info" | "warn"; url?: string; until?: string };
  maintenance: { enabled: boolean; message: string; from?: string; until?: string };
  footer_links: { label: string; url: string }[];
}
export type SharedKey = keyof SharedValueMap;
