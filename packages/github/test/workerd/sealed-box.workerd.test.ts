import nacl from "tweetnacl";
import { blake2b } from "@noble/hashes/blake2.js";
import { describe, expect, it } from "vitest";
import { sealBox } from "../../src/codespaces.ts";

// Runs inside workerd: proves the sealed box needs no Node or wasm APIs.
// libsodium cannot load here, so open with the same construction from tweetnacl.
function openSealedBox(sealed: Uint8Array, publicKey: Uint8Array, secretKey: Uint8Array): Uint8Array | null {
  const ephemeralPublicKey = sealed.subarray(0, nacl.box.publicKeyLength);
  const nonceInput = new Uint8Array(64);
  nonceInput.set(ephemeralPublicKey, 0);
  nonceInput.set(publicKey, 32);

  return nacl.box.open(
    sealed.subarray(nacl.box.publicKeyLength),
    blake2b(nonceInput, { dkLen: nacl.box.nonceLength }),
    ephemeralPublicKey,
    secretKey,
  );
}

describe("sealBox in workerd", () => {
  it("runs in the Workers runtime", () => {
    expect(navigator.userAgent).toBe("Cloudflare-Workers");
  });

  it("round-trips random messages", () => {
    for (let round = 0; round < 50; round += 1) {
      const recipient = nacl.box.keyPair();
      const message = nacl.randomBytes(round * 37);

      expect(openSealedBox(sealBox(message, recipient.publicKey), recipient.publicKey, recipient.secretKey)).toEqual(
        message,
      );
    }
  });
});
