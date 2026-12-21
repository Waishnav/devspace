// Bundles the runner and its workspace dependencies into one file that can be
// fetched by URL into a Codespace and run with plain `node`.
import { build } from "esbuild";
import { chmod, copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const outfile = fileURLToPath(new URL("../dist/devspace-runner.mjs", import.meta.url));

await build({
  entryPoints: [fileURLToPath(new URL("../src/cli.ts", import.meta.url))],
  outfile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: true,
  legalComments: "none",
  // The source's shebang is kept by esbuild; nothing is left external.
  logLevel: "info",
});

await chmod(outfile, 0o755);

// The same bytes under a non-JavaScript name, which the MCP Worker imports as text
// (`@devspace/runner/bundle`, a wrangler Text rule) and serves to Codespaces.
await copyFile(outfile, fileURLToPath(new URL("../dist/devspace-runner.bundle.txt", import.meta.url)));
