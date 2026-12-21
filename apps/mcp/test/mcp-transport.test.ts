import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("GET and DELETE /mcp on a stateless server", () => {
  it("answer 405 with Allow: POST at once, signed in or not, instead of a stream that never ends", async () => {
    for (const method of ["GET", "DELETE"]) {
      for (const authorization of [undefined, "Bearer dev-test-token-123"]) {
        const headers = new Headers({ accept: "text/event-stream" });

        if (authorization) {
          headers.set("authorization", authorization);
        }

        const response = await exports.default.fetch("http://mcp.test/mcp", { method, headers });

        expect(response.status, `${method} ${authorization ? "signed in" : "anonymous"}`).toBe(405);
        expect(response.headers.get("allow")).toBe("POST");
        expect(await response.text()).toBe("");
      }
    }
  });
});
