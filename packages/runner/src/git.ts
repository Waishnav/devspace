import { spawn } from "node:child_process";

export interface GitResult {
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly code: number;
}

export class GitError extends Error {
  readonly args: ReadonlyArray<string>;
  readonly code: number;

  constructor(args: ReadonlyArray<string>, code: number, stderr: string) {
    super(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
    this.args = args;
    this.code = code;
  }
}

export interface GitOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Exit codes treated as success (default `[0]`). */
  readonly okCodes?: ReadonlyArray<number>;
  /** Written to stdin, which is otherwise closed. */
  readonly input?: string | Buffer;
}

// Git runs with prompts disabled and no pager: the runner is headless and a
// credential prompt would hang a handoff forever.
export function git(args: ReadonlyArray<string>, options: GitOptions): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: options.cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_PAGER: "cat",
        ...options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    // Closed straight away when there is no input, so git never waits on it.
    child.stdin.end(options.input);

    const out: Buffer[] = [];
    let stderr = "";

    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const exit = code ?? 1;
      const result = { stdout: Buffer.concat(out), stderr, code: exit };

      if ((options.okCodes ?? [0]).includes(exit)) {
        resolve(result);
      } else {
        reject(new GitError(args, exit, stderr));
      }
    });
  });
}

export async function gitText(args: ReadonlyArray<string>, options: GitOptions): Promise<string> {
  return (await git(args, options)).stdout.toString("utf8").trim();
}
