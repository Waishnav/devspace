import { account, createDb, verifyRun } from "@devspace/db";
import { createGitHubGateway } from "@devspace/github";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkerEnv } from "./env.ts";
import { logCostEvent, type TelemetryOrigin } from "./telemetry.ts";

/** The branch `devspace verify` force-pushes a workspace's changes to. */
export function shadowRefFor(workspaceId: string): string {
  return `devspace/${workspaceId}`;
}

const CLEANUP_TIMEOUT_MS = 10_000;

export interface ShadowBranchCleanupInput {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly repo: string;
  /** The deleting user's token; when absent, the workspace owner's linked GitHub token is used. */
  readonly githubToken?: string;
  readonly userId: string;
  readonly origin: TelemetryOrigin;
}

/**
 * Best-effort deletion of a workspace's shadow branch when the workspace is deleted or expires.
 * Never throws and gives up after a bounded wait: the workspace delete has already happened.
 */
export async function cleanupShadowBranch(env: Pick<WorkerEnv, "DB">, input: ShadowBranchCleanupInput): Promise<void> {
  const log = (terminalReason: string, error?: string) =>
    logCostEvent({
      event: "workspace.shadow_ref.cleanup",
      organizationId: input.organizationId,
      objectId: input.workspaceId,
      origin: input.origin,
      terminalReason,
      error,
    });

  const work = async (): Promise<void> => {
    const db = createDb(env.DB);

    const runs = await db
      .select({ commitSha: verifyRun.commitSha })
      .from(verifyRun)
      .where(and(eq(verifyRun.workspaceId, input.workspaceId), eq(verifyRun.organizationId, input.organizationId)));

    // Verify never pushed for this workspace, so any branch of that name is someone's work.
    if (runs.length === 0) {
      log("no_verify_runs");

      return;
    }

    const token =
      input.githubToken ??
      (
        await db
          .select({ accessToken: account.accessToken })
          .from(account)
          .where(and(eq(account.userId, input.userId), eq(account.providerId, "github")))
          .limit(1)
      )[0]?.accessToken ??
      undefined;

    if (!token) {
      log("no_github_token");

      return;
    }

    const outcome = await Effect.runPromise(
      createGitHubGateway(token).deleteShadowRef(
        input.repo,
        shadowRefFor(input.workspaceId),
        new Set(runs.map((run) => run.commitSha)),
      ),
    );

    log(outcome);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${CLEANUP_TIMEOUT_MS}ms`)), CLEANUP_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    log("failed", err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}
