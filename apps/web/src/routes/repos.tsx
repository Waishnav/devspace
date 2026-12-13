import { useQuery } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import { FolderGit2, Lock, RefreshCw, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { fetchRepos } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";

export const Route = createFileRoute("/repos")({
  component: ReposRoute,
});

function ReposRoute() {
  const { devToken } = useDevToken();

  const reposQuery = useQuery({
    queryKey: ["repos", devToken],
    queryFn: () => fetchRepos(devToken),
  });

  const repos = reposQuery.data ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Repositories</h1>
          <p className="text-xs text-muted-foreground">
            Repositories accessible to your active organization for Edge VFS hydration and BYO GitHub CI.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link to="/settings/org">
            <Button variant="outline" size="sm">
              Manage GitHub App
            </Button>
          </Link>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void reposQuery.refetch();
            }}
          >
            <RefreshCw />
            Refresh
          </Button>
        </div>
      </div>

      {repos.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center space-y-2">
            <FolderGit2 className="mx-auto size-6 text-muted-foreground" />
            <p className="text-xs text-muted-foreground">
              No repositories loaded yet. Sign in with GitHub or configure a local dev token in{" "}
              <Link to="/settings/account" className="underline text-foreground">
                Account Settings
              </Link>
              .
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="divide-y divide-border rounded-lg border border-border bg-card">
          {repos.map((repo) => (
            <div key={repo.fullName} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-medium text-foreground">{repo.fullName}</span>
                  {repo.private && (
                    <Badge variant="outline" className="gap-1">
                      <Lock className="size-2.5" />
                      Private
                    </Badge>
                  )}
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  Default branch: <span className="font-mono">{repo.defaultBranch}</span>
                </div>
              </div>
              <Badge variant={repo.hasDevspaceWorkflow ? "success" : "secondary"}>
                <ShieldCheck className="size-3" />
                {repo.hasDevspaceWorkflow ? "CI Verify Ready" : "Needs devspace-verify.yml"}
              </Badge>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
