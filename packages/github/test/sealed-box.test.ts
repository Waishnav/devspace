import sodium from "libsodium-wrappers";
import nacl from "tweetnacl";
import { beforeAll, describe, expect, it } from "vitest";
import { sealBox, sealGitHubSecret } from "../src/index.ts";

// Law: anything sealed to a public key opens with the matching private key, under
// libsodium itself (the implementation GitHub's docs use), not our own code.
describe("sealBox", () => {
  beforeAll(async () => {
    await sodium.ready;
  });

  it("opens with libsodium crypto_box_seal_open for random keys and messages", () => {
    for (let round = 0; round < 200; round += 1) {
      const recipient = sodium.crypto_box_keypair();
      const message = nacl.randomBytes(Math.floor(Math.random() * 2048));
      const sealed = sealBox(message, recipient.publicKey);

      expect(sealed.length).toBe(message.length + sodium.crypto_box_SEALBYTES);
      expect(sodium.crypto_box_seal_open(sealed, recipient.publicKey, recipient.privateKey)).toEqual(message);
    }
  });

  it("does not open with a different private key", () => {
    const recipient = sodium.crypto_box_keypair();
    const other = sodium.crypto_box_keypair();
    const sealed = sealBox(new TextEncoder().encode("runner-token"), recipient.publicKey);

    expect(() => sodium.crypto_box_seal_open(sealed, other.publicKey, other.privateKey)).toThrow();
  });

  it("round-trips a GitHub secret through base64 key and ciphertext", () => {
    const recipient = sodium.crypto_box_keypair();
    const value = "drs_💡 runner token\n";
    const encrypted = sealGitHubSecret(value, sodium.to_base64(recipient.publicKey, sodium.base64_variants.ORIGINAL));

    const opened = sodium.crypto_box_seal_open(
      sodium.from_base64(encrypted, sodium.base64_variants.ORIGINAL),
      recipient.publicKey,
      recipient.privateKey,
    );

    expect(new TextDecoder().decode(opened)).toBe(value);
  });

  it("rejects a public key of the wrong length", () => {
    expect(() => sealBox(new Uint8Array([1]), new Uint8Array(31))).toThrow(/32-byte public key/);
  });
});
