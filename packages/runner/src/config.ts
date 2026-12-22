export const DEFAULT_SERVER_URL = "wss://mcp.devspace.run/api/runner/ws";

export interface RunnerConfig {
  readonly url: string;
  readonly token: string;
  readonly codespaceName: string;
  readonly repository: string;
  readonly repoDir: string;
  readonly idleMs: number;
}

export type ConfigResult = { readonly ok: true; readonly config: RunnerConfig } | { readonly ok: false; readonly errors: string[] };

/**
 * Reads configuration from the environment. `CODESPACE_NAME` and
 * `GITHUB_REPOSITORY` are set by GitHub inside every Codespace;
 * `DEVSPACE_RUNNER_TOKEN` is the Codespace's own `GITHUB_TOKEN`, which DevSpace
 * checks against GitHub; no secret is provisioned.
 */
export function readConfig(env: NodeJS.ProcessEnv, cwd: string): ConfigResult {
  const errors: string[] = [];

  const required = (name: string): string => {
    const value = env[name]?.trim() ?? "";

    if (value.length === 0) {
      errors.push(`${name} is not set`);
    }

    return value;
  };

  const token = required("DEVSPACE_RUNNER_TOKEN");
  const codespaceName = required("CODESPACE_NAME");
  const repository = required("GITHUB_REPOSITORY");
  const url = env.DEVSPACE_RUNNER_URL?.trim() || DEFAULT_SERVER_URL;
  // Longer than the longest idle stop a user can set (60 minutes), so DevSpace's stop always comes
  // first: an idle exit is final (the supervisor does not restart a clean exit), so it is only the
  // backstop for a Codespace DevSpace never stopped.
  const idleMinutes = Number(env.DEVSPACE_RUNNER_IDLE_MINUTES ?? "90");

  const urlError = checkServerUrl(url);

  if (urlError !== null) {
    errors.push(urlError);
  }

  if (repository.length > 0 && !/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    errors.push("GITHUB_REPOSITORY must look like owner/name");
  }

  if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) {
    errors.push("DEVSPACE_RUNNER_IDLE_MINUTES must be a positive number");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    config: {
      url,
      token,
      codespaceName,
      repository,
      repoDir: env.DEVSPACE_REPO_DIR?.trim() || cwd,
      idleMs: idleMinutes * 60 * 1000,
    },
  };
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Decided on the parsed URL, never the string: `ws://localhost:x@evil/` dials evil.
function checkServerUrl(url: string): string | null {
  if (!URL.canParse(url)) {
    return "DEVSPACE_RUNNER_URL is not a valid URL";
  }

  const parsed = new URL(url);

  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    return "DEVSPACE_RUNNER_URL must be a ws:// or wss:// URL";
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return "DEVSPACE_RUNNER_URL must not contain credentials";
  }

  // The token rides on the upgrade request; never send it in cleartext off the machine.
  if (parsed.protocol === "ws:" && !LOCAL_HOSTS.has(parsed.hostname)) {
    return "DEVSPACE_RUNNER_URL must use wss:// unless it points at localhost";
  }

  return null;
}
