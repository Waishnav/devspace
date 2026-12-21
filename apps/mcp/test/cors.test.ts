import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PATHS = [
  "/mcp",
  "/health",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-authorization-server",
  "/api/auth/oauth2/token",
  "/api/auth/get-session",
  "/api/repos",
  "/api/workspaces",
  "/api/github/installations",
  "/api/repos/wyomlabs/devspace/settings",
  "/api/workspaces/ws_1/verify-runs",
  "/api/dev/qa/bootstrap",
];

const ANONYMOUS_PATHS = new Set(PATHS.slice(0, 5));

async function request(path: string, method: "GET" | "POST" | "OPTIONS", origin: string | null) {
  const headers = new Headers();

  if (origin) {
    headers.set("Origin", origin);
  }

  if (method === "OPTIONS") {
    headers.set("Access-Control-Request-Method", "PATCH");
    headers.set("Access-Control-Request-Headers", "content-type,authorization");
  }

  const response = await exports.default.fetch(`https://mcp.devspace.test${path}`, { method, headers });
  await response.body?.cancel();

  return {
    allowOrigin: response.headers.get("Access-Control-Allow-Origin"),
    allowCredentials: response.headers.get("Access-Control-Allow-Credentials"),
    allowMethods: response.headers.get("Access-Control-Allow-Methods"),
  };
}

describe("CORS", () => {
  const appOrigin = new URL(env.APP_URL).origin;
  const origins = [appOrigin, "https://evil.example", `${appOrigin}.evil.example`, "null", null];

  it("allows credentials only for the dashboard origin, and only anonymous access to the MCP and OAuth endpoints otherwise", async () => {
    for (const path of PATHS) {
      for (const method of ["GET", "POST", "OPTIONS"] as const) {
        for (const origin of origins) {
          const cors = await request(path, method, origin);
          const label = `${method} ${path} from ${origin ?? "(no origin)"}`;

          if (path === "/api/dev/qa/bootstrap" && method === "POST") {
            // The QA bootstrap handler answers before CORS: no cross-origin access from anywhere.
            expect({ label, ...cors, allowMethods: null }).toEqual({ label, allowOrigin: null, allowCredentials: null, allowMethods: null });
          } else if (origin === appOrigin) {
            expect({ label, allowOrigin: cors.allowOrigin, allowCredentials: cors.allowCredentials }).toEqual({
              label,
              allowOrigin: appOrigin,
              allowCredentials: "true",
            });

            if (method === "OPTIONS") {
              expect(cors.allowMethods, label).toContain("PATCH");
            }
          } else {
            expect(cors.allowCredentials, label).toBeNull();
            expect(cors.allowOrigin, label).toBe(ANONYMOUS_PATHS.has(path) ? "*" : null);
          }
        }
      }
    }
  });
});
