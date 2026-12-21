import { Context, Data, type Effect } from "effect";
import { z } from "zod";
import type { OrgRole } from "./types.ts";

/** Where commands that need a real machine run for a repository. Chosen by the user, never the model. */
export type ComputeMode = "ci" | "codespace";

export const COMPUTE_MODES = ["ci", "codespace"] as const satisfies ReadonlyArray<ComputeMode>;

import { CODESPACE_MACHINES, type CodespaceMachine, REPO_COMPUTE_BOUNDS } from "./compute-policy.ts";

export { CODESPACE_MACHINES, type CodespaceMachine, REPO_COMPUTE_BOUNDS };

/** Per-repository compute policy the user sets in the dashboard. */
export interface RepoComputeConfig {
  readonly computeMode: ComputeMode;
  /** Whether `devspace verify --cmd` may run arbitrary commands in CI for this repository. */
  readonly allowVerifyCommand: boolean;
  readonly codespaceMachine: CodespaceMachine;
  readonly codespaceIdleMinutes: number;
  readonly codespaceRetentionDays: number;
  readonly codespaceDailyHoursCap: number;
}

export const DEFAULT_REPO_COMPUTE_CONFIG: RepoComputeConfig = {
  computeMode: "ci",
  allowVerifyCommand: true,
  codespaceMachine: "basicLinux32gb",
  codespaceIdleMinutes: 5,
  codespaceRetentionDays: 7,
  codespaceDailyHoursCap: 8,
};

const boundedInt = (bounds: { readonly min: number; readonly max: number }) =>
  z.number().int().min(bounds.min).max(bounds.max);

/** A partial settings update. Unknown keys and out-of-bounds values are rejected, never clamped. */
export const RepoComputeConfigPatch = z
  .strictObject({
    computeMode: z.enum(COMPUTE_MODES),
    allowVerifyCommand: z.boolean(),
    codespaceMachine: z.enum(CODESPACE_MACHINES),
    codespaceIdleMinutes: boundedInt(REPO_COMPUTE_BOUNDS.codespaceIdleMinutes),
    codespaceRetentionDays: boundedInt(REPO_COMPUTE_BOUNDS.codespaceRetentionDays),
    codespaceDailyHoursCap: boundedInt(REPO_COMPUTE_BOUNDS.codespaceDailyHoursCap),
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, { message: "Provide at least one setting to change." });

export type RepoComputeConfigPatch = z.infer<typeof RepoComputeConfigPatch>;

export type OrganizationKind = "personal" | "team";

/**
 * Who may change repository compute settings. Codespace mode spends GitHub quota, so in a team
 * organization only owners and admins decide; a personal organization's member decides for themself.
 */
export function canEditRepoComputeSettings(role: OrgRole, organizationKind: OrganizationKind): boolean {
  return organizationKind === "personal" || role === "owner" || role === "admin";
}

export interface ComputeExecInput {
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly command: string;
}

export interface ComputeExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export class ComputeError extends Data.TaggedError("ComputeError")<{
  readonly mode: ComputeMode;
  readonly message: string;
}> {}

/** Runs machine-needing commands for a workspace. Implementations arrive with the routing PRs. */
export class ComputeBackend extends Context.Service<
  ComputeBackend,
  {
    readonly mode: ComputeMode;
    readonly exec: (input: ComputeExecInput) => Effect.Effect<ComputeExecResult, ComputeError>;
  }
>()("@devspace/core/ComputeBackend") {}
