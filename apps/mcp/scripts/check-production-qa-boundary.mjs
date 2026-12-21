// Builds the Worker for production and for local dev and checks that the local
// QA bootstrap (src/qa-bootstrap.ts) ships only in the latter. The dev build is
// the control: if it stops containing the markers, they have drifted from the
// code and this check would pass vacuously.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const markers = ["/api/dev/qa/bootstrap", "x-devspace-qa-secret", "DEVSPACE_QA_BOOTSTRAP_SECRET", "QA bootstrap"];

function build(environment) {
  const outdir = mkdtempSync(join(tmpdir(), `devspace-qa-boundary-${environment ?? "dev"}-`));
  const args = ["exec", "wrangler", "deploy", "--dry-run", "--outdir", outdir];

  if (environment) args.push("--env", environment);
  const result = spawnSync("pnpm", args, { cwd: appRoot, encoding: "utf8", env: { ...process.env, CI: "1" } });

  if (result.status !== 0) {
    rmSync(outdir, { recursive: true, force: true });
    throw new Error(`wrangler build (${environment ?? "dev"}) failed:\n${result.stderr || result.stdout}`);
  }

  return outdir;
}

function markersIn(directory) {
  const found = new Set();

  for (const entry of readdirSync(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !/\.(?:js|mjs|cjs|json|map)$/.test(entry.name)) continue;

    // Source maps embed original sources; only shipped code matters.
    if (entry.name.endsWith(".map")) continue;
    const contents = readFileSync(join(entry.parentPath, entry.name), "utf8");

    for (const marker of markers) if (contents.includes(marker)) found.add(marker);
  }

  return found;
}

const production = build("production");
const dev = build(undefined);

try {
  const leaked = markersIn(production);

  if (leaked.size > 0) {
    throw new Error(`Production Worker bundle contains the QA bootstrap: ${[...leaked].join(", ")}`);
  }

  const control = markersIn(dev);
  const missing = markers.filter((marker) => !control.has(marker));

  if (missing.length > 0) {
    throw new Error(
      `Dev Worker bundle is missing QA markers (${missing.join(", ")}); update the markers in ${fileURLToPath(import.meta.url)}.`,
    );
  }

  console.log("Production Worker bundle excludes the QA bootstrap; the dev bundle includes it.");
} finally {
  rmSync(production, { recursive: true, force: true });
  rmSync(dev, { recursive: true, force: true });
}
