import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, GitBranch, RefreshCw } from "lucide-react";
import { CodespaceSyncNotice } from "@/components/CodespaceSyncNotice";
import { DeleteWorkspaceButton } from "@/components/DeleteWorkspaceButton";
import { DiffViewer } from "@/components/DiffViewer";
import { VerifyRunHistory } from "@/components/VerifyRunHistory";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { fetchWorkspaceStatus } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";

export const Route = createFileRoute("/workspaces/$id")({
  component: WorkspaceDetailRoute,
});

function WorkspaceDetailRoute() {
  const { id } = Route.useParams();
  const { devToken } = useDevToken();
  const navigate = useNavigate();

  const statusQuery = useQuery({
    queryKey: ["workspace-status", id, devToken],
    queryFn: () => fetchWorkspaceStatus(id, devToken),
  });

  const meta = statusQuery.data?.metadata;
  const diff = statusQuery.data?.diff;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <Link
            to="/"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft className="size-3" />
            Back to Overview
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-mono text-lg font-semibold tracking-tight">{meta?.repo ?? id}</h1>
            {meta && (
              <Badge variant="outline" className="font-mono">
                <GitBranch className="size-3" />
                {meta.branchName}
              </Badge>
            )}
          </div>
          {meta && (
            <p className="font-mono text-[11px] text-muted-foreground">
              Base: {meta.baseRef} ({meta.baseSha.slice(0, 8)}) · Workspace: {meta.workspaceId}
            </p>
          )}
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {meta && (
            <DeleteWorkspaceButton
              workspaceId={id}
              onDeleted={() => {
                void navigate({ to: "/" });
              }}
            />
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void statusQuery.refetch();
            }}
          >
            <RefreshCw />
            Refresh
          </Button>
        </div>
      </div>

      {meta && <VerifyRunHistory workspaceId={id} />}

      {statusQuery.data && (
        <CodespaceSyncNotice
          codespaceHasNewerChanges={statusQuery.data.codespaceHasNewerChanges}
          syncedAt={statusQuery.data.syncedAt}
          ownership={statusQuery.data.ownership}
        />
      )}

      {diff ? (
        <DiffViewer diff={diff} />
      ) : (
        <Card>
          <CardContent className="py-10 text-center text-xs text-muted-foreground">
            {statusQuery.isLoading
              ? "Loading workspace diff..."
              : "Workspace not found or not accessible in your active organization."}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
