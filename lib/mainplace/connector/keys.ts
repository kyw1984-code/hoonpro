/**
 * Key parsing shared by the site side (public keys) and the hub side (private key).
 * Accepted text forms:
 *   - PEM (SPKI for public, PKCS#8 for private), with real newlines or literal "\n"
 *   - the bare base64 body of that PEM on one line (handy for env vars)
 *   - a JWK JSON string ({"kty":"OKP","crv":"Ed25519",...})
 */
import { importJWK, importPKCS8, importSPKI } from "jose";
import type { JWK } from "jose";
import { TOKEN_ALG } from "./protocol.js";

export type VerifyKey = CryptoKey | Uint8Array;

function normalizePem(text: string, label: "PUBLIC KEY" | "PRIVATE KEY"): string {
  let s = text.trim().replace(/\\n/g, "\n").replace(/\r/g, "");
  if (!s.includes("-----BEGIN")) {
    const body = s.replace(/\s+/g, "");
    const lines = body.match(/.{1,64}/g) ?? [];
    s = `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
  }
  return s;
}

function parseJwk(text: string): JWK | null {
  const s = text.trim();
  if (!s.startsWith("{")) return null;
  const jwk = JSON.parse(s) as JWK;
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519") throw new Error("JWK must be an Ed25519 OKP key");
  return jwk;
}

/** Imports an Ed25519 public key. Refuses private key material: a site must never hold it. */
export async function importPublicKey(text: string): Promise<VerifyKey> {
  const jwk = parseJwk(text);
  if (jwk) {
    if ("d" in jwk) throw new Error("Refusing a private JWK as a public key");
    return (await importJWK(jwk, TOKEN_ALG)) as VerifyKey;
  }
  if (text.includes("PRIVATE KEY")) throw new Error("Refusing a private key as a public key");
  return importSPKI(normalizePem(text, "PUBLIC KEY"), TOKEN_ALG);
}

/** Imports the hub's Ed25519 private key. */
export async function importPrivateKey(text: string): Promise<VerifyKey> {
  const jwk = parseJwk(text);
  if (jwk) {
    if (!("d" in jwk)) throw new Error("JWK has no private part");
    return (await importJWK(jwk, TOKEN_ALG)) as VerifyKey;
  }
  return importPKCS8(normalizePem(text, "PRIVATE KEY"), TOKEN_ALG);
}

const encoder = new TextEncoder();

/** base64url(SHA-256(raw body)) — the `bh` claim. */
export async function hashBody(rawBody: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(rawBody));
  const bytes = new Uint8Array(digest);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
