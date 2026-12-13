import { GitHubApiError } from "@devspace/core";
import { Effect } from "effect";

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function encodeJsonBase64Url(payload: Record<string, string | number>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));

  return encodeBase64Url(bytes);
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");

  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return bytes.buffer;
}

function toHex(bytes: Uint8Array): string {
  let output = "";

  for (const byte of bytes) {
    output += byte.toString(16).padStart(2, "0");
  }

  return output;
}

function timingSafeEqualString(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }

  let diff = 0;

  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }

  return diff === 0;
}

export async function verifyGitHubWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string,
): Promise<boolean> {
  if (!signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const expectedHex = signatureHeader.slice("sha256=".length).trim().toLowerCase();

  if (expectedHex.length !== 64) {
    return false;
  }

  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signatureBuffer = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
  const actualHex = toHex(new Uint8Array(signatureBuffer));

  return timingSafeEqualString(actualHex, expectedHex);
}

export async function createGitHubAppJwt(appId: string, privateKeyPem: string): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const headerSegment = encodeJsonBase64Url({ alg: "RS256", typ: "JWT" });

  const payloadSegment = encodeJsonBase64Url({
    iat: nowSeconds - 60,
    exp: nowSeconds + 540,
    iss: appId,
  });

  const signingInput = `${headerSegment}.${payloadSegment}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signatureBuffer = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );

  return `${signingInput}.${encodeBase64Url(new Uint8Array(signatureBuffer))}`;
}

export interface InstallationTokenResult {
  readonly token: string;
  readonly expiresAt: string;
}

export function mintGitHubInstallationToken(params: {
  readonly appId: string;
  readonly privateKeyPem: string;
  readonly installationId: number;
}): Effect.Effect<InstallationTokenResult, GitHubApiError> {
  return Effect.tryPromise({
    try: async () => {
      const jwt = await createGitHubAppJwt(params.appId, params.privateKeyPem);

      const response = await fetch(
        `https://api.github.com/app/installations/${params.installationId}/access_tokens`,
        {
          method: "POST",
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${jwt}`,
            "User-Agent": "DevSpace-v2",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        },
      );

      if (!response.ok) {
        const body = await response.text();
        throw new Error(`GitHub installation token request failed (${response.status}): ${body}`);
      }

      // SAFETY: GitHub /app/installations/:id/access_tokens returns { token, expires_at }.
      const data = (await response.json()) as {
        readonly token?: string;
        readonly expires_at?: string;
      };

      if (!data.token) {
        throw new Error("GitHub installation token response did not include a token.");
      }

      return {
        token: data.token,
        expiresAt: data.expires_at ?? new Date(Date.now() + 3600_000).toISOString(),
      };
    },
    catch: (err) =>
      new GitHubApiError({
        operation: "mintGitHubInstallationToken",
        message: err instanceof Error ? err.message : String(err),
      }),
  });
}
