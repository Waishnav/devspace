// Dependency-free on purpose: the dashboard imports these through "@devspace/core/compute-policy"
// without pulling effect or zod into the browser bundle.

/** GitHub Codespaces machine types DevSpace offers: 2-core, 4-core and 8-core. */
export const CODESPACE_MACHINES = ["basicLinux32gb", "standardLinux32gb", "premiumLinux"] as const;

export type CodespaceMachine = (typeof CODESPACE_MACHINES)[number];

/** Inclusive bounds for the numeric Codespace policy settings. */
export const REPO_COMPUTE_BOUNDS = {
  // DevSpace stops the box itself; GitHub's own 15-minute idle timer is only the backstop.
  codespaceIdleMinutes: { min: 1, max: 60 },
  // GitHub's retention_period_minutes allows at most 14 days.
  codespaceRetentionDays: { min: 1, max: 14 },
  codespaceDailyHoursCap: { min: 1, max: 24 },
} as const;
