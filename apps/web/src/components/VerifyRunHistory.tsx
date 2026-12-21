import type { VerifyRunState } from "@devspace/core";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, ShieldCheck } from "lucide-react";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fetchVerifyRuns } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";

interface StatusDisplay {
  readonly label: string;
  readonly variant: BadgeProps["variant"];
}

const STATUS_DISPLAY = {
  passed: { label: "Passed", variant: "success" },
  failed: { label: "Failed", variant: "destructive" },
  cancelled: { label: "Cancelled", variant: "secondary" },
  queued: { label: "Queued", variant: "warning" },
  in_progress: { label: "Running", variant: "warning" },
  no_ci: { label: "No CI workflow", variant: "secondary" },
} satisfies Record<VerifyRunState, StatusDisplay>;

function statusDisplay(status: string): StatusDisplay {
  if (!Object.hasOwn(STATUS_DISPLAY, status)) {
    return { label: status, variant: "secondary" };
  }

  // SAFETY: Object.hasOwn above proves status is one of STATUS_DISPLAY's VerifyRunState keys.
  return STATUS_DISPLAY[status as VerifyRunState];
}

function formatRelative(iso: string): string {
  const seconds = Math.round((Date.now() - Date.parse(iso)) / 1000);
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

  if (Math.abs(seconds) < 60) {
    return format.format(-seconds, "second");
  }

  if (Math.abs(seconds) < 3600) {
    return format.format(-Math.round(seconds / 60), "minute");
  }

  if (Math.abs(seconds) < 86_400) {
    return format.format(-Math.round(seconds / 3600), "hour");
  }

  return format.format(-Math.round(seconds / 86_400), "day");
}

export function VerifyRunHistory({ workspaceId }: { readonly workspaceId: string }) {
  const { devToken } = useDevToken();

  const runsQuery = useQuery({
    queryKey: ["verify-runs", workspaceId, devToken],
    queryFn: () => fetchVerifyRuns(workspaceId, devToken),
  });

  const runs = runsQuery.data ?? [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-muted-foreground" />
          Verify runs
        </CardTitle>
      </CardHeader>
      <CardContent className="px-0 pb-1">
        {runsQuery.isLoading ? (
          <p className="px-5 pb-4 text-xs text-muted-foreground">Loading verify runs...</p>
        ) : runsQuery.error ? (
          <p className="px-5 pb-4 text-xs text-destructive">Could not load verify runs: {runsQuery.error.message}</p>
        ) : runs.length === 0 ? (
          <p className="px-5 pb-4 text-xs text-muted-foreground">
            No verify runs yet. Runs appear here when the agent calls{" "}
            <code className="font-mono text-foreground">devspace verify</code> in this workspace.
          </p>
        ) : (
          <ul className="divide-y divide-border border-t border-border">
            {runs.map((run) => (
              <li key={run.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-2.5 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <Badge variant={statusDisplay(run.status).variant}>{statusDisplay(run.status).label}</Badge>
                  <span className="font-mono text-foreground">{run.target}</span>
                  <span className="font-mono text-[11px] text-muted-foreground">{run.commitSha.slice(0, 8)}</span>
                </div>
                <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                  <time dateTime={run.createdAt} title={new Date(run.createdAt).toLocaleString()}>
                    {formatRelative(run.createdAt)}
                  </time>
                  {run.htmlUrl ? (
                    <a
                      href={run.htmlUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-medium hover:text-foreground"
                    >
                      View on GitHub
                      <ExternalLink className="size-3" />
                    </a>
                  ) : (
                    <span>No GitHub run</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
