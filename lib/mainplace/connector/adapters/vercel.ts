/**
 * Adapters for plain Vercel Functions (no framework).
 *
 * Web-standard handler:
 *   // api/mainplace.ts
 *   import { toVercelHandler } from "@mainplace/connector/vercel";
 *   export default { fetch: toVercelHandler(connector) };
 *   // or: export const { GET, POST } = toVercelRoute(connector);
 *
 * Node handler (VercelRequest / VercelResponse, Express-style):
 *   // api/mainplace.ts
 *   import { toNodeHandler } from "@mainplace/connector/vercel";
 *   export const config = { api: { bodyParser: false } }; // keep the raw body
 *   export default toNodeHandler(connector);
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connector } from "../types.js";
import { BASE_HEADERS, MAX_BODY_BYTES, bodyTooLarge, discoveryOf, methodNotAllowed } from "./http.js";
import { webDiscovery, webMethodNotAllowed, webPost } from "./web.js";

/** Single Web-standard entry point handling GET (discovery) and POST (signed ops). */
export function toVercelHandler(connector: Connector): (request: Request) => Promise<Response> {
  return async (request: Request) => {
    const method = request.method.toUpperCase();
    if (method === "GET" || method === "HEAD") return webDiscovery(connector);
    if (method === "POST") return webPost(connector, request);
    return webMethodNotAllowed();
  };
}

/** Per-method exports for Vercel Functions that use `export function GET/POST`. */
export function toVercelRoute(connector: Connector): {
  GET: (request: Request) => Promise<Response>;
  POST: (request: Request) => Promise<Response>;
} {
  const handler = toVercelHandler(connector);
  return { GET: handler, POST: handler };
}

/** IncomingMessage as Vercel's Node helpers (or Express) may have decorated it. */
export type NodeRequestLike = IncomingMessage & { body?: unknown; rawBody?: unknown };

class BodyTooLargeError extends Error {}

function readStream(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function toText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return null;
}

/**
 * Recovers the raw request body.
 *   1. `req.rawBody` when a framework kept it.
 *   2. The request stream when it has not been consumed (body parser off).
 *   3. `req.body` as string/Buffer.
 *   4. Last resort, an already parsed `req.body` object re-serialized with JSON.stringify.
 *      This matches what the hub sent (it also uses JSON.stringify) but is not guaranteed
 *      byte-identical, so prefer turning the body parser off.
 */
export async function readNodeBody(req: NodeRequestLike): Promise<string> {
  const raw = toText(req.rawBody);
  if (raw !== null) return raw;

  if (!req.readableEnded && !req.destroyed && req.readable) {
    const text = await readStream(req);
    if (text.length > 0) return text;
  }

  let parsed: unknown;
  try {
    parsed = req.body; // may be a lazy getter that throws on invalid JSON
  } catch {
    return "";
  }
  const text = toText(parsed);
  if (text !== null) return text;
  if (parsed === undefined || parsed === null) return "";
  return JSON.stringify(parsed);
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = BASE_HEADERS) {
  res.statusCode = status;
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.end(JSON.stringify(body));
}

/** Node (req, res) handler: Vercel `api/*.ts` with VercelRequest, Express, or node:http. */
export function toNodeHandler(connector: Connector): (req: NodeRequestLike, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "GET" || method === "HEAD") {
      const result = discoveryOf(connector);
      send(res, result.status, result.body, { ...BASE_HEADERS, ...result.headers });
      return;
    }
    if (method !== "POST") {
      const result = methodNotAllowed();
      send(res, result.status, result.body, result.headers);
      return;
    }

    let body: string;
    try {
      body = await readNodeBody(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        const tooLarge = bodyTooLarge();
        send(res, tooLarge.status, tooLarge.body);
        return;
      }
      body = "";
    }

    const header = req.headers.authorization;
    const authorization = Array.isArray(header) ? (header[0] ?? null) : (header ?? null);
    const result = await connector.handle({ body, authorization });
    send(res, result.status, result.body);
  };
}
