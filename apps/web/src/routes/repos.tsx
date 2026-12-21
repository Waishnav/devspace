import type { ComputeMode } from "@devspace/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import { useRef } from "react";
import { Cloud, ExternalLink, FolderGit2, Lock, RefreshCw, ShieldCheck, Workflow } from "lucide-react";
import { CodespaceCard } from "@/components/CodespaceCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { type RepoWithSettings, fetchGitHubInstallations, fetchRepos, updateRepoSettings } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/repos")({
  component: ReposRoute,
});

const COMPUTE_MODE_LABELS: Record<ComputeMode, string> = {
  ci: "GitHub Actions CI",
  codespace: "GitHub Codespaces",
};

function ReposRoute() {
  const { devToken } = useDevToken();

  const reposQuery = useQuery({
    queryKey: ["repos", devToken],
    queryFn: () => fetchRepos(devToken),
  });

  const repos = reposQuery.data?.repos ?? [];
  const canEditSettings = reposQuery.data?.canEditSettings ?? false;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Repositories</h1>
          <p className="text-xs text-muted-foreground">
            Repositories your GitHub App installations give DevSpace access to, and where each one runs commands that
            need a machine.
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

      {reposQuery.data?.error && (
        <p className="text-xs text-destructive">Could not load repositories: {reposQuery.data.error}</p>
      )}

      {repos.length === 0 ? (
        <EmptyRepos loading={reposQuery.isLoading} signedIn={reposQuery.data?.signedIn ?? false} />
      ) : (
        <div className="divide-y divide-border rounded-lg border border-border bg-card">
          {repos.map((repo) => (
            <RepoRow key={repo.fullName} repo={repo} canEditSettings={canEditSettings} />
          ))}
        </div>
      )}
    </div>
  );
}

function RepoRow({ repo, canEditSettings }: { readonly repo: RepoWithSettings; readonly canEditSettings: boolean }) {
  const { devToken } = useDevToken();
  const queryClient = useQueryClient();

  // `disabled` only applies after a re-render; this ref stops a fast double click sending two PATCHes.
  const inFlight = useRef(false);

  const modeMutation = useMutation({
    mutationFn: (computeMode: ComputeMode) => updateRepoSettings(repo, { computeMode }, devToken),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["repos"] }),
    onSettled: () => {
      inFlight.current = false;
    },
  });

  const mode = modeMutation.isPending && modeMutation.variables ? modeMutation.variables : repo.settings.computeMode;

  return (
    <div className="space-y-3 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-medium text-foreground">{repo.fullName}</span>
            {repo.private && (
              <Badge variant="outline" className="gap-1">
                <Lock className="size-2.5" />
                Private
              </Badge>
            )}
            <Badge
              variant={repo.hasDevspaceWorkflow ? "success" : "secondary"}
              title={
                repo.hasDevspaceWorkflow
                  ? "devspace-verify.yml was found when a workspace was last opened on this repository."
                  : "No devspace-verify.yml was found, or no workspace has been opened on this repository yet."
              }
            >
              <ShieldCheck className="size-3" />
              {repo.hasDevspaceWorkflow ? "CI Verify Ready" : "Needs devspace-verify.yml"}
            </Badge>
          </div>
          <div className="text-[11px] text-muted-foreground">
            Default branch: <span className="font-mono">{repo.defaultBranch}</span>
          </div>
        </div>

        <div className="flex flex-col items-end gap-1">
          {canEditSettings ? (
            <div
              role="radiogroup"
              aria-label={`Compute mode for ${repo.fullName}`}
              className="inline-flex rounded-md border border-border bg-background p-0.5"
            >
              {(["ci", "codespace"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={mode === option}
                  disabled={modeMutation.isPending}
                  onClick={() => {
                    if (inFlight.current || option === repo.settings.computeMode) {
                      return;
                    }

                    inFlight.current = true;
                    modeMutation.mutate(option);
                  }}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded px-2.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-default",
                    mode === option
                      ? "bg-secondary text-secondary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {option === "ci" ? <Workflow className="size-3" /> : <Cloud className="size-3" />}
                  {COMPUTE_MODE_LABELS[option]}
                </button>
              ))}
            </div>
          ) : (
            <Badge variant="outline" title="Only organization owners or admins can change compute mode.">
              {repo.settings.computeMode === "ci" ? <Workflow className="size-3" /> : <Cloud className="size-3" />}
              {COMPUTE_MODE_LABELS[repo.settings.computeMode]}
            </Badge>
          )}
          {modeMutation.error && (
            <span className="text-[11px] text-destructive">Not saved: {modeMutation.error.message}</span>
          )}
        </div>
      </div>
      {/* Follows the saved mode, not the optimistic toggle: Start and Rebuild refuse until the mode is saved. */}
      {repo.settings.computeMode === "codespace" && <CodespaceCard repo={repo} canEditSettings={canEditSettings} />}
    </div>
  );
}

function EmptyRepos({ loading, signedIn }: { readonly loading: boolean; readonly signedIn: boolean }) {
  const { devToken } = useDevToken();

  const installationsQuery = useQuery({
    queryKey: ["github-installations", devToken],
    queryFn: () => fetchGitHubInstallations(devToken),
    enabled: signedIn,
  });

  const installUrl = installationsQuery.data?.installUrl;

  return (
    <Card>
      <CardContent className="py-10 text-center space-y-2">
        <FolderGit2 className="mx-auto size-6 text-muted-foreground" />
        {loading ? (
          <p className="text-xs text-muted-foreground">Loading repositories...</p>
        ) : signedIn ? (
          <>
            <p className="text-xs text-muted-foreground">
              DevSpace only sees repositories the GitHub App is installed on.
            </p>
            {installUrl && (
              <a
                href={installUrl}
                className="inline-flex items-center gap-1 text-xs font-medium text-foreground underline"
              >
                Install the GitHub App on a repository
                <ExternalLink className="size-3" />
              </a>
            )}
          </>
        ) : (
          <p className="text-xs text-muted-foreground">
            Sign in with GitHub or configure a local dev token in{" "}
            <Link to="/settings/account" className="underline text-foreground">
              Account Settings
            </Link>
            .
          </p>
        )}
      </CardContent>
    </Card>
  );
}
