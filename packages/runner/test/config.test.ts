import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config.ts";

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

describe("config URL law", () => {
  it("a plain ws:// URL is accepted only when the host it dials is this machine", () => {
    const userinfo = fc.constantFrom("", "localhost:pass@", "127.0.0.1:x@", "[::1]:p@", "user@", "user:pw@");
    const host = fc.constantFrom("localhost", "127.0.0.1", "[::1]", "evil.invalid", "localhost.evil.invalid", "127.0.0.1.nip.io", "LOCALHOST");
    const port = fc.constantFrom("", ":8787", ":1");
    const tail = fc.constantFrom("", "/", "/ws", "/api/runner/ws?x=1", "#frag");
    const scheme = fc.constantFrom("ws://", "wss://", "WS://", "http://");

    fc.assert(
      fc.property(scheme, userinfo, host, port, tail, (prefix, info, name, suffix, rest) => {
        const url = `${prefix}${info}${name}${suffix}${rest}`;
        const result = readConfig({ DEVSPACE_RUNNER_TOKEN: "t", CODESPACE_NAME: "c", GITHUB_REPOSITORY: "o/r", DEVSPACE_RUNNER_URL: url }, "/");

        if (!result.ok) return;

        const parsed = new URL(result.config.url);

        // Never credentials in the URL, never plaintext off this machine.
        expect(parsed.username + parsed.password).toBe("");
        expect(["ws:", "wss:"]).toContain(parsed.protocol);

        if (parsed.protocol === "ws:") expect(LOCAL.has(parsed.hostname)).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });
});
