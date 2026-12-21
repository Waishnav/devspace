import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import { Check, Copy, ExternalLink, GitBranch, RefreshCw, TerminalSquare } from "lucide-react";
import { useState } from "react";
import { CodespaceSyncNotice } from "@/components/CodespaceSyncNotice";
import { DeleteWorkspaceButton } from "@/components/DeleteWorkspaceButton";
import { DiffViewer } from "@/components/DiffViewer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { MCP_BASE_URL, fetchWorkspaceDiff, fetchWorkspaces } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";

export const Route = createFileRoute("/")({
  component: OverviewRoute,
});

function OverviewRoute() {
  const { devToken } = useDevToken();
  const [copied, setCopied] = useState(false);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);

  const workspacesQuery = useQuery({
    queryKey: ["workspaces", devToken],
    queryFn: () => fetchWorkspaces(devToken),
  });

  const workspaces = workspacesQuery.data ?? [];
  const activeWorkspaceId = selectedWorkspaceId ?? workspaces[0]?.id ?? null;

  const diffQuery = useQuery({
    queryKey: ["workspace-diff", activeWorkspaceId, devToken],
    queryFn: () => (activeWorkspaceId ? fetchWorkspaceDiff(activeWorkspaceId, devToken) : null),
    enabled: Boolean(activeWorkspaceId),
  });

  const mcpEndpoint = `${MCP_BASE_URL}/mcp`;

  const handleCopy = async (): Promise<void> => {
    await navigator.clipboard.writeText(mcpEndpoint);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Overview</h1>
          <p className="text-xs text-muted-foreground">
            Connect any AI client to your Edge VFS MCP server and inspect active workspaces.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void workspacesQuery.refetch();
            void diffQuery.refetch();
          }}
        >
          <RefreshCw />
          Refresh
        </Button>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <TerminalSquare className="size-4 text-muted-foreground" />
            Connect your AI Client (MCP)
          </CardTitle>
          <CardDescription>
            Paste this Streamable HTTP endpoint into ChatGPT, Gemini, or Claude. OAuth 2.1 Dynamic Client
            Registration is advertised at{" "}
            <code className="font-mono text-foreground">/.well-known/oauth-protected-resource</code>.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center gap-2">
          <code className="flex-1 rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-foreground">
            {mcpEndpoint}
          </code>
          <Button
            variant="secondary"
            onClick={() => {
              void handleCopy();
            }}
          >
            {copied ? <Check className="text-emerald-400" /> : <Copy />}
            {copied ? "Copied" : "Copy URL"}
          </Button>
        </CardContent>
      </Card>

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Active Edge Workspaces</h2>
          <Badge variant="outline" className="font-mono">
            {workspaces.length} total
          </Badge>
        </div>

        {workspaces.length === 0 ? (
          <Card>
            <CardContent className="py-10 text-center text-xs text-muted-foreground">
              No workspaces hydrated yet. Ask your AI client to call{" "}
              <code className="font-mono text-foreground">open_workspace</code> on a GitHub repository.
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {workspaces.map((ws) => {
              const selected = ws.id === activeWorkspaceId;

              return (
                <Card
                  key={ws.id}
                  className={selected ? "border-ring bg-accent/30 transition-colors" : "transition-colors hover:border-ring/60"}
                >
                  <CardContent className="p-4 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedWorkspaceId(ws.id)}
                        className="text-left min-w-0 flex-1 cursor-pointer"
                      >
                        <div className="truncate font-mono text-xs font-medium text-foreground">
                          {ws.repoFullName}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                          <GitBranch className="size-3" />
                          <span className="truncate">{ws.branchName}</span>
                        </div>
                      </button>
                      <Badge variant={ws.dirtyFilesCount > 0 ? "warning" : "secondary"}>
                        {ws.dirtyFilesCount} dirty
                      </Badge>
                    </div>
                    {ws.task && <p className="line-clamp-2 text-xs text-muted-foreground">{ws.task}</p>}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <span className="flex-1 font-mono text-[10px] text-muted-foreground">{ws.id}</span>
                      <DeleteWorkspaceButton
                        workspaceId={ws.id}
                        onDeleted={() => {
                          if (selectedWorkspaceId === ws.id) {
                            setSelectedWorkspaceId(null);
                          }
                        }}
                      />
                      <Link
                        to="/workspaces/$id"
                        params={{ id: ws.id }}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                      >
                        Inspect diff
                        <ExternalLink className="size-3" />
                      </Link>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>

      {activeWorkspaceId && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">
              Workspace Diff <span className="font-mono text-xs text-muted-foreground">({activeWorkspaceId})</span>
            </h2>
            <Link
              to="/workspaces/$id"
              params={{ id: activeWorkspaceId }}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              Open full view →
            </Link>
          </div>
          {diffQuery.data && (
            <CodespaceSyncNotice
              codespaceHasNewerChanges={diffQuery.data.codespaceHasNewerChanges}
              syncedAt={diffQuery.data.syncedAt}
            />
          )}
          {diffQuery.data ? (
            <DiffViewer diff={diffQuery.data} />
          ) : (
            <Card>
              <CardContent className="py-8 text-center text-xs text-muted-foreground">
                {diffQuery.isLoading ? "Loading workspace diff..." : "No diff available for this workspace."}
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
