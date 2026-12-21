import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "DevSpace Test",
  GIT_AUTHOR_EMAIL: "test@devspace.invalid",
  GIT_COMMITTER_NAME: "DevSpace Test",
  GIT_COMMITTER_EMAIL: "test@devspace.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

export interface TempRepo {
  readonly dir: string;
  readonly sha: string;
  readonly files: Readonly<Record<string, string>>;
  cleanup(): void;
}

export function tempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), `devspace-runner-${prefix}-`));
}

/** A real Git repository with one commit, standing in for the Codespace's checkout. */
export function makeRepo(files: Readonly<Record<string, string>>): TempRepo {
  const dir = tempDir("repo");

  const run = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();

  run("init", "-q", "-b", "main");

  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }

  run("add", "-A");
  run("commit", "-q", "-m", "base");

  return { dir, sha: run("rev-parse", "HEAD"), files, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function silentLogger() {
  const noop = () => undefined;

  return { info: noop, warn: noop, error: noop };
}
