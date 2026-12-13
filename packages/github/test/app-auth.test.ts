import { describe, expect, it } from "vitest";
import { createGitHubAppJwt, verifyGitHubWebhookSignature } from "../src/app-auth.ts";

async function signBody(secret: string, body: string): Promise<string> {
  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  const bytes = new Uint8Array(sig);
  let hex = "";

  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }

  return `sha256=${hex}`;
}

describe("@devspace/github app-auth", () => {
  it("verifies valid HMAC-SHA256 GitHub webhook signatures and rejects tampered payloads", async () => {
    const secret = "whsec_devspace_test";
    const body = JSON.stringify({ action: "completed", workflow_run: { id: 42 } });
    const validSig = await signBody(secret, body);

    expect(await verifyGitHubWebhookSignature(secret, body, validSig)).toBe(true);
    expect(await verifyGitHubWebhookSignature(secret, `${body} `, validSig)).toBe(false);
    expect(await verifyGitHubWebhookSignature(secret, body, "sha256=deadbeef")).toBe(false);
    expect(await verifyGitHubWebhookSignature(secret, body, "")).toBe(false);
  });

  it("mints a valid 3-part RS256 JWT using Web Crypto", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );

    const exported = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
    const bytes = new Uint8Array(exported);
    let binary = "";

    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }

    const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(binary)}\n-----END PRIVATE KEY-----`;
    const jwt = await createGitHubAppJwt("123456", pem);
    const parts = jwt.split(".");

    expect(parts.length).toBe(3);
  });
});
