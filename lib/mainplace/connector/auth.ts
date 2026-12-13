/**
 * Request authentication for the site side.
 *
 * Order of checks (cheapest and least revealing first):
 *   bearer token present -> signature (any configured key) -> iss / aud / time window
 *   -> body hash (`bh`) -> body is JSON -> `op` claim equals body.op -> one-time `jti`.
 * The nonce is consumed last so a rejected request never burns a jti.
 *
 * Callers get a machine-readable `reason` for logging (`onAuthFailure`). It must not be
 * sent to the client: the response carries only the error code.
 */
import { compactVerify } from "jose";
import { CLOCK_SKEW_SECONDS, TOKEN_ALG, TOKEN_ISSUER, TOKEN_TTL_SECONDS } from "./protocol.js";
import type { HubTokenClaims } from "./protocol.js";
import type { NonceStore } from "./types.js";
import { hashBody, importPublicKey } from "./keys.js";
import type { VerifyKey } from "./keys.js";

export type AuthFailureReason =
  | "missing_token"
  | "malformed_token"
  | "bad_signature"
  | "bad_issuer"
  | "wrong_audience"
  | "bad_time_claims"
  | "expired"
  | "not_yet_valid"
  | "ttl_too_long"
  | "missing_claims"
  | "body_hash_mismatch"
  | "malformed_body"
  | "op_mismatch"
  | "replay";

export type AuthResult =
  | { ok: true; claims: HubTokenClaims; request: Record<string, unknown> }
  | { ok: false; code: "unauthorized" | "replay" | "bad_request"; reason: AuthFailureReason };

export interface AuthInput {
  authorization: string | null | undefined;
  rawBody: string;
  siteId: string;
  keys: VerifyKey[];
  nonceStore: NonceStore;
  /** Current time in milliseconds. */
  nowMs: number;
}

const MAX_TOKEN_LENGTH = 4096;
const decoder = new TextDecoder();

const keyCache = new Map<string, Promise<VerifyKey | null>>();

/**
 * Imports the configured public keys (cached per key text). Keys that cannot be
 * parsed are dropped; the caller treats "no usable key" as not configured.
 */
export async function loadPublicKeys(texts: string[]): Promise<VerifyKey[]> {
  const loaded = await Promise.all(
    texts.map((text) => {
      let pending = keyCache.get(text);
      if (!pending) {
        pending = importPublicKey(text).catch(() => null);
        if (keyCache.size > 16) keyCache.clear();
        keyCache.set(text, pending);
      }
      return pending;
    }),
  );
  return loaded.filter((k): k is VerifyKey => k !== null);
}

function bearer(authorization: string | null | undefined): string | null {
  if (!authorization) return null;
  const m = /^Bearer[ ]+([A-Za-z0-9._~+/=-]+)$/i.exec(authorization.trim());
  return m ? m[1] : null;
}

function fail(reason: AuthFailureReason): AuthResult {
  if (reason === "replay") return { ok: false, code: "replay", reason };
  if (reason === "malformed_body") return { ok: false, code: "bad_request", reason };
  return { ok: false, code: "unauthorized", reason };
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function authenticate(input: AuthInput): Promise<AuthResult> {
  const token = bearer(input.authorization);
  if (!token) return fail("missing_token");
  if (token.length > MAX_TOKEN_LENGTH || token.split(".").length !== 3) return fail("malformed_token");

  // 1. Signature, against each configured key (two keys = rotation window).
  let payloadBytes: Uint8Array | null = null;
  for (const key of input.keys) {
    try {
      const verified = await compactVerify(token, key, { algorithms: [TOKEN_ALG] });
      payloadBytes = verified.payload;
      break;
    } catch {
      // try the next key
    }
  }
  if (!payloadBytes) return fail("bad_signature");

  let claims: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(payloadBytes));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fail("malformed_token");
    claims = parsed as Record<string, unknown>;
  } catch {
    return fail("malformed_token");
  }

  // 2. Issuer and audience.
  if (claims.iss !== TOKEN_ISSUER) return fail("bad_issuer");
  if (typeof claims.aud !== "string" || claims.aud !== input.siteId) return fail("wrong_audience");

  // 3. Time window.
  const { iat, exp } = claims;
  if (typeof iat !== "number" || typeof exp !== "number" || !Number.isFinite(iat) || !Number.isFinite(exp)) {
    return fail("bad_time_claims");
  }
  if (exp <= iat) return fail("bad_time_claims");
  if (exp - iat > TOKEN_TTL_SECONDS) return fail("ttl_too_long");
  const nowSec = input.nowMs / 1000;
  if (nowSec >= exp + CLOCK_SKEW_SECONDS) return fail("expired");
  if (iat > nowSec + CLOCK_SKEW_SECONDS) return fail("not_yet_valid");

  // 4. Remaining required claims.
  const { jti, sub, bh, op } = claims;
  if (
    typeof jti !== "string" ||
    jti.length === 0 ||
    jti.length > 256 ||
    typeof sub !== "string" ||
    sub.length === 0 ||
    typeof bh !== "string" ||
    typeof op !== "string"
  ) {
    return fail("missing_claims");
  }

  // 5. The token is bound to this exact body.
  if (!timingSafeEqual(bh, await hashBody(input.rawBody))) return fail("body_hash_mismatch");

  // 6. Body must be a JSON object whose op matches the signed op.
  let request: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(input.rawBody);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fail("malformed_body");
    request = parsed as Record<string, unknown>;
  } catch {
    return fail("malformed_body");
  }
  if (typeof request.op !== "string") return fail("malformed_body");
  if (request.op !== op) return fail("op_mismatch");

  // 7. One-time nonce, remembered until the token can no longer be valid.
  const ttl = Math.max(1, Math.ceil(exp + CLOCK_SKEW_SECONDS - nowSec));
  const fresh = await input.nonceStore.checkAndRemember(jti, ttl);
  if (!fresh) return fail("replay");

  return { ok: true, claims: claims as unknown as HubTokenClaims, request };
}

/** Fixed-window, per-instance limiter. `limit <= 0` disables it. */
export function createRateLimiter(limitPerMinute: number, now: () => number): () => boolean {
  let windowStart = 0;
  let count = 0;
  return () => {
    if (limitPerMinute <= 0) return true;
    const t = now();
    if (t - windowStart >= 60_000 || t < windowStart) {
      windowStart = t;
      count = 0;
    }
    count += 1;
    return count <= limitPerMinute;
  };
}
