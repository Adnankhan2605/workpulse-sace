import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)");
  if (process.env["NODE_ENV"] === "production") {
    headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  }
  if (!headers.has("Content-Security-Policy")) {
    headers.set(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data: blob: https:",
        "connect-src 'self' https://*.supabase.co https://generativelanguage.googleapis.com",
        "object-src 'none'",
        "base-uri 'self'",
      ].join("; "),
    );
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleBattalionApi(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path !== "/api/presence" && path !== "/api/battalions") {
    return null;
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });

  const { resolveAuthenticatedUserFromRequest } = await import("./lib/auth.server.ts");
  const auth = await resolveAuthenticatedUserFromRequest(request);
  if (!auth) {
    return json({ ok: false, error: "Unauthorized: Please sign in to continue." }, 401);
  }

  try {
    if (path === "/api/presence" && (request.method === "PUT" || request.method === "POST")) {
      const { saveUserPresenceRecord } = await import("./lib/battalion.server.ts");
      const payload = await request.json();
      const result = await saveUserPresenceRecord(auth.userId, payload);
      return json(result, 200);
    }

    if (path === "/api/battalions" && request.method === "GET") {
      const { fetchPopulatedBattalions } = await import("./lib/battalion.server.ts");
      const result = await fetchPopulatedBattalions(auth.userId);
      return json(result, 200);
    }

    if (path === "/api/battalions" && request.method === "POST") {
      if (auth.role !== "admin" && auth.role !== "super_admin") {
        return json({ ok: false, error: "Forbidden: Admin or Super Admin role required." }, 403);
      }
      const { createBattalionRecord } = await import("./lib/battalion.server.ts");
      const payload = await request.json();
      const result = await createBattalionRecord(auth.userId, auth.role, payload);
      return json(result, 201);
    }

    return json({ ok: false, error: "Method not allowed." }, 405);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Request failed.";
    const status = message.startsWith("Forbidden:") ? 403 : 400;
    return json({ ok: false, error: message }, status);
  }
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      const apiResponse = await handleBattalionApi(request);
      if (apiResponse) {
        return withSecurityHeaders(apiResponse);
      }
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      const normalized = await normalizeCatastrophicSsrResponse(response);
      return withSecurityHeaders(normalized);
    } catch (error) {
      console.error(error);
      return withSecurityHeaders(
        new Response(renderErrorPage(), {
          status: 500,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    }
  },
};
