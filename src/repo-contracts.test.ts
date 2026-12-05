import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { listMigrationManifest } from "./db/migrations.js";
import { isJsonString, isObjectValue } from "./json-value.js";
import { resolveSubagentsConfig, subagentsConfigSchema } from "./local-agent-config.js";
import { loadLocalAgentProfiles } from "./local-agent-profiles.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("database migrations are strictly sequential 1..N with unique non-empty names", () => {
  const manifest = listMigrationManifest();
  assert.ok(manifest.length > 0, "expected at least one migration");

  const seenNames = new Set<string>();

  for (let index = 0; index < manifest.length; index += 1) {
    const entry = manifest[index]!;
    assert.equal(entry.version, index + 1, `migration ${entry.name} must have version ${index + 1}`);
    assert.ok(entry.name.trim().length > 0, `migration ${entry.version} must have a non-empty name`);
    assert.ok(!seenNames.has(entry.name), `duplicate migration name: ${entry.name}`);
    seenNames.add(entry.name);
  }
});

test("GitCMS collection and singleton files use valid slug filenames and omit inner name fields", () => {
  const sitesDir = join(REPO_ROOT, ".gitcms", "sites");

  if (!existsSync(sitesDir)) return;

  const slugPattern = /^[a-z0-9_-]+$/;

  for (const siteEntry of readdirSync(sitesDir, { withFileTypes: true })) {
    if (!siteEntry.isDirectory()) continue;

    for (const group of ["collections", "singletons"] as const) {
      const groupDir = join(sitesDir, siteEntry.name, group);

      if (!existsSync(groupDir)) continue;

      for (const fileEntry of readdirSync(groupDir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith(".jsonc")) continue;

        const stem = basename(fileEntry.name, ".jsonc");
        assert.match(stem, slugPattern, `${group}/${fileEntry.name} must match ${slugPattern}`);

        const raw = readFileSync(join(groupDir, fileEntry.name), "utf8");
        const errors: ParseError[] = [];
        const parsed = parseJsonc(raw, errors);

        assert.equal(errors.length, 0, `${group}/${fileEntry.name} must be valid JSONC`);
        assert.ok(isObjectValue(parsed), `${group}/${fileEntry.name} must parse to a JSON object`);
        assert.equal("name" in parsed, false, `${group}/${fileEntry.name} must not define an inner "name" property`);
      }
    }
  }
});

test("QA replay scenarios in scripts/qa/scenarios are valid and non-empty", () => {
  const scenariosDir = join(REPO_ROOT, "scripts", "qa", "scenarios");
  const files = readdirSync(scenariosDir).filter((file) => file.endsWith(".json")).sort();
  assert.ok(files.length > 0, "expected at least one QA scenario");

  for (const file of files) {
    const parsed = JSON.parse(readFileSync(join(scenariosDir, file), "utf8"));
    assert.ok(isObjectValue(parsed), `${file} must be a JSON object`);
    assert.ok(isJsonString(parsed.description), `${file} must have a string description`);
    assert.ok(isObjectValue(parsed.fixture) && isObjectValue(parsed.fixture.files), `${file} must define fixture.files`);
    assert.ok(Array.isArray(parsed.steps) && parsed.steps.length > 0, `${file} must define at least one step`);

    for (const step of parsed.steps) {
      assert.ok(isObjectValue(step), `${file} step must be an object`);
      assert.ok(isJsonString(step.tool), `${file} step must name a tool`);
      assert.ok(isObjectValue(step.arguments), `${file} step must provide arguments object`);
    }
  }
});

test("example agent profiles in examples/agents parse cleanly with the profile loader", async () => {
  const examplesDir = join(REPO_ROOT, "examples", "agents");
  const expectedFiles = readdirSync(examplesDir).filter((file) => file.endsWith(".md"));
  assert.ok(expectedFiles.length > 0, "expected at least one example profile");

  const profiles = await loadLocalAgentProfiles(
    {
      devspaceAgentsDir: examplesDir,
      subagents: resolveSubagentsConfig(subagentsConfigSchema.parse({ enabled: true, providers: [] })),
    },
    REPO_ROOT,
    { includeDisabled: true },
  );

  assert.equal(profiles.length, expectedFiles.length, "every examples/agents/*.md file must load as a valid profile");
});

test("bundled subagents skill documents only real CLI subcommands", () => {
  const skillSource = readFileSync(join(REPO_ROOT, "skills", "subagents", "SKILL.md"), "utf8");
  const cliSource = readFileSync(join(REPO_ROOT, "src", "cli.ts"), "utf8");
  const matches = skillSource.matchAll(/devspace agents ([a-z][a-z-]*)/g);
  const documentedSubcommands = new Set<string>();

  for (const match of matches) {
    const subcommand = match[1];

    if (subcommand) documentedSubcommands.add(subcommand);
  }

  assert.ok(documentedSubcommands.size > 0, "expected subcommands in skills/subagents/SKILL.md");

  for (const subcommand of documentedSubcommands) {
    assert.ok(
      cliSource.includes(`"${subcommand}"`),
      `skills/subagents/SKILL.md references \`devspace agents ${subcommand}\`, which was not found in src/cli.ts`,
    );
  }
});

test("MCP tool surface descriptions do not imply shell containment or leak internal engines", () => {
  const toolSources = [
    readFileSync(join(REPO_ROOT, "src", "server.ts"), "utf8"),
    readFileSync(join(REPO_ROOT, "src", "pi-tools.ts"), "utf8"),
  ];

  for (const source of toolSources) {
    assert.doesNotMatch(
      source,
      /description:\s*["'`][^"'`]*(shell|command)[^"'`]*(sandboxed|contained to allowed roots)/i,
      "shell tool descriptions must never imply shell execution is contained to allowed roots",
    );
    assert.doesNotMatch(
      source,
      /description:\s*["'`][^"'`]*(pi-coding-agent|drizzle|koffi|quickjs)/i,
      "model-facing tool descriptions must not leak internal implementation libraries",
    );
  }
});
