import { describe, expect, it } from "vitest";
import { getQaBootstrapRefusal, QA_BOOTSTRAP_PATH, QA_SECRET_HEADER } from "../src/qa-bootstrap.ts";

const secret = "q".repeat(48);

const localEnv = {
  DEVSPACE_QA_BOOTSTRAP_SECRET: secret,
  BETTER_AUTH_SECRET: "a-different-better-auth-secret-32-chars",
  MCP_PUBLIC_URL: "http://127.0.0.1:41234",
};

function request(origin: string, headers: Record<string, string> = {}): Request {
  return new Request(`${origin}${QA_BOOTSTRAP_PATH}`, {
    method: "POST",
    headers: { [QA_SECRET_HEADER]: secret, ...headers },
  });
}

describe("QA bootstrap request gate", () => {
  it("accepts a direct local request that carries the secret", async () => {
    for (const origin of ["http://127.0.0.1:41234", "http://localhost:41234", "http://[::1]:41234"]) {
      expect(await getQaBootstrapRefusal(request(origin), localEnv)).toBeNull();
    }

    // Local workerd may report the loopback visitor address.
    const viaWorkerd = request("http://127.0.0.1:41234", { "cf-connecting-ip": "127.0.0.1" });
    expect(await getQaBootstrapRefusal(viaWorkerd, localEnv)).toBeNull();
  });

  it("stays hidden unless the secret is configured, strong, distinct and presented", async () => {
    const local = "http://127.0.0.1:41234";
    expect(await getQaBootstrapRefusal(request(local), { ...localEnv, DEVSPACE_QA_BOOTSTRAP_SECRET: undefined })).toBe(
      "missing-secret",
    );
    expect(await getQaBootstrapRefusal(request(local), { ...localEnv, DEVSPACE_QA_BOOTSTRAP_SECRET: "short" })).toBe(
      "missing-secret",
    );
    expect(await getQaBootstrapRefusal(request(local), { ...localEnv, BETTER_AUTH_SECRET: secret })).toBe(
      "missing-secret",
    );
    expect(await getQaBootstrapRefusal(request(local, { [QA_SECRET_HEADER]: "" }), localEnv)).toBe("wrong-secret");
    expect(await getQaBootstrapRefusal(request(local, { [QA_SECRET_HEADER]: `${secret}x` }), localEnv)).toBe(
      "wrong-secret",
    );
  });

  it("refuses anything that came through Cloudflare or a non-local server, even with the secret", async () => {
    const local = "http://127.0.0.1:41234";
    expect(await getQaBootstrapRefusal(request(local, { "cf-ray": "8f00000000000000-BOM" }), localEnv)).toBe(
      "through-cloudflare",
    );
    expect(await getQaBootstrapRefusal(request(local, { "cf-connecting-ip": "203.0.113.7" }), localEnv)).toBe(
      "through-cloudflare",
    );
    expect(await getQaBootstrapRefusal(request("https://local-mcp.devspace.run"), localEnv)).toBe("non-local-host");
    expect(
      await getQaBootstrapRefusal(request(local), { ...localEnv, MCP_PUBLIC_URL: "https://mcp.devspace.run" }),
    ).toBe("non-local-server");
  });
});
