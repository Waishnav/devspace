/** Compares two secrets without leaking their length or common prefix through timing. */
export async function constantTimeSecretEquals(provided: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();

  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);

  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}
