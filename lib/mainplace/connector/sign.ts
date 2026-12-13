/**
 * Hub-side request signing. Lives in the connector package so the hub and the sites
 * share one implementation of the token format. Sites never import this file.
 *
 *   import { signHubRequest } from "@mainplace/connector/sign";
 *   const { token, body } = await signHubRequest({ privateKey, siteId, operator, body: { op: "health" } });
 *   await fetch(siteUrl + CONNECTOR_PATH, {
 *     method: "POST",
 *     headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
 *     body, // send exactly this string: the token is bound to its hash
 *   });
 */
import { CompactSign, exportPKCS8, exportSPKI, generateKeyPair as joseGenerateKeyPair } from "jose";
import { TOKEN_ALG, TOKEN_ISSUER, TOKEN_TTL_SECONDS } from "./protocol.js";
import type { ConnectorOp, ConnectorRequest, HubTokenClaims } from "./protocol.js";
import { hashBody, importPrivateKey } from "./keys.js";

export { hashBody } from "./keys.js";

export interface SignHubRequestInput {
  /** Ed25519 private key: PKCS#8 PEM, its bare base64 body, a JWK JSON string, or a CryptoKey. */
  privateKey: string | CryptoKey;
  /** Target site's MAINPLACE_SITE_ID (token audience). */
  siteId: string;
  /** Operator email, or "system" for scheduled jobs. */
  operator: string;
  /** Request object (serialized here) or an already serialized JSON string (sent as is). */
  body: ConnectorRequest | Record<string, unknown> | string;
  /** Defaults to the body's op. */
  op?: ConnectorOp | string;
  /** Current time: epoch milliseconds, a Date, or a function returning epoch milliseconds. */
  now?: number | Date | (() => number);
  /** Token lifetime in seconds. Default and site-side maximum: TOKEN_TTL_SECONDS. */
  ttlSeconds?: number;
  /** One-time nonce. Default: 18 random bytes, base64url. */
  jti?: string;
}

export interface SignedHubRequest {
  /** Compact JWT for `Authorization: Bearer <token>`. */
  token: string;
  /** Exact request body to send. */
  body: string;
  claims: HubTokenClaims;
}

const encoder = new TextEncoder();
const privateKeyCache = new Map<string, ReturnType<typeof importPrivateKey>>();

function resolveNowMs(now: SignHubRequestInput["now"]): number {
  if (now === undefined) return Date.now();
  if (typeof now === "function") return now();
  if (now instanceof Date) return now.getTime();
  return now;
}

function randomJti(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function loadPrivateKey(key: string | CryptoKey) {
  if (typeof key !== "string") return Promise.resolve(key);
  let pending = privateKeyCache.get(key);
  if (!pending) {
    pending = importPrivateKey(key);
    pending.catch(() => privateKeyCache.delete(key));
    if (privateKeyCache.size > 8) privateKeyCache.clear();
    privateKeyCache.set(key, pending);
  }
  return pending;
}

export async function signHubRequest(input: SignHubRequestInput): Promise<SignedHubRequest> {
  const body = typeof input.body === "string" ? input.body : JSON.stringify(input.body);

  let op = input.op;
  if (op === undefined) {
    const parsed: unknown = typeof input.body === "string" ? JSON.parse(input.body) : input.body;
    op = (parsed as { op?: string } | null)?.op;
  }
  if (typeof op !== "string" || op.length === 0) throw new Error("signHubRequest: op is missing");
  if (!input.siteId) throw new Error("signHubRequest: siteId is missing");
  if (!input.operator) throw new Error("signHubRequest: operator is missing");

  const iat = Math.floor(resolveNowMs(input.now) / 1000);
  const claims: HubTokenClaims = {
    iss: TOKEN_ISSUER,
    aud: input.siteId,
    iat,
    exp: iat + (input.ttlSeconds ?? TOKEN_TTL_SECONDS),
    jti: input.jti ?? randomJti(),
    sub: input.operator,
    bh: await hashBody(body),
    op: op as ConnectorOp,
  };

  const key = await loadPrivateKey(input.privateKey);
  const token = await new CompactSign(encoder.encode(JSON.stringify(claims)))
    .setProtectedHeader({ alg: TOKEN_ALG, typ: "JWT" })
    .sign(key);

  return { token, body, claims };
}

export interface MainplaceKeyPair {
  /** SPKI PEM — goes to each site as MAINPLACE_PUBLIC_KEY. */
  publicKey: string;
  /** PKCS#8 PEM — stays in the hub only. */
  privateKey: string;
}

/** Generates a fresh Ed25519 key pair as PEM strings. */
export async function generateKeyPair(): Promise<MainplaceKeyPair> {
  const pair = await joseGenerateKeyPair(TOKEN_ALG, { crv: "Ed25519", extractable: true });
  return {
    publicKey: (await exportSPKI(pair.publicKey)).trim(),
    privateKey: (await exportPKCS8(pair.privateKey)).trim(),
  };
}
