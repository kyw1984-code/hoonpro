/**
 * Next.js App Router adapter.
 *
 *   // app/api/mainplace/route.ts
 *   import { toNextRoute } from "@mainplace/connector/next";
 *   import { connector } from "@/lib/mainplace";
 *   export const { GET, POST } = toNextRoute(connector);
 *
 * Uses only Web Request/Response, so it has no dependency on the `next` package.
 */
import type { Connector } from "../types.js";
import { webDiscovery, webPost } from "./web.js";

export interface NextRoute {
  GET: (request: Request) => Promise<Response>;
  POST: (request: Request) => Promise<Response>;
}

export function toNextRoute(connector: Connector): NextRoute {
  return {
    async GET(request: Request) {
      // Reading a request header keeps this handler request-time under Cache Components,
      // so `configured` always reflects the current env and is never prerendered.
      void request.headers.get("accept");
      return webDiscovery(connector);
    },
    POST: (request: Request) => webPost(connector, request),
  };
}
