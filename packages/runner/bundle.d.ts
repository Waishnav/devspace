/**
 * `@devspace/runner/bundle`: the built `dist/devspace-runner.mjs` as text (its copy `dist/devspace-runner.bundle.txt`). The MCP Worker imports
 * it through a wrangler Text rule and serves it to Codespaces; it is never executed there.
 */
declare const bundle: string;

export default bundle;
