import { describe, expect, it } from "vitest";
import { decodeBase64Utf8, isSkippableVfsPath, parseGhArgs } from "../src/index.ts";

describe("@devspace/github", () => {
  it("parses gh CLI arguments and flags accurately", () => {
    const parsed = parseGhArgs([
      "pr",
      "create",
      "--title",
      "Add v2 verify workflow",
      "-b",
      "Sets up CI",
      "--draft",
    ]);

    expect(parsed.positionals).toEqual(["pr", "create"]);
    expect(parsed.flags.get("--title")).toBe("Add v2 verify workflow");
    expect(parsed.flags.get("-b")).toBe("Sets up CI");
    expect(parsed.boolFlags.has("--draft")).toBe(true);
  });

  it("filters binary and oversized paths during hydration", () => {
    expect(isSkippableVfsPath("assets/logo.png", 1024)).toBe(true);
    expect(isSkippableVfsPath("node_modules/pkg/index.js", 100)).toBe(true);
    expect(isSkippableVfsPath("src/index.ts", 500_000)).toBe(true);
    expect(isSkippableVfsPath("src/index.ts", 2048)).toBe(false);
  });

  it("decodes UTF-8 base64 payloads without Node Buffer dependency", () => {
    const encoded = btoa("hello devspace v2\n");
    expect(decodeBase64Utf8(encoded)).toBe("hello devspace v2\n");
  });
});
