/** Web-standard (Request -> Response) handlers, used by the Next and Vercel adapters. */
import type { Connector } from "../types.js";
import { BASE_HEADERS, MAX_BODY_BYTES, bodyTooLarge, discoveryOf, methodNotAllowed } from "./http.js";

function json(status: number, body: unknown, headers: Record<string, string> = BASE_HEADERS): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

export function webDiscovery(connector: Connector): Response {
  const result = discoveryOf(connector);
  return json(result.status, result.body, { ...BASE_HEADERS, ...result.headers });
}

export async function webPost(connector: Connector, request: Request): Promise<Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    const tooLarge = bodyTooLarge();
    return json(tooLarge.status, tooLarge.body);
  }
  // Raw text, not request.json(): the token is bound to the exact bytes.
  const body = await request.text();
  const result = await connector.handle({ body, authorization: request.headers.get("authorization") });
  return json(result.status, result.body);
}

export function webMethodNotAllowed(): Response {
  const result = methodNotAllowed();
  return json(result.status, result.body, result.headers);
}
