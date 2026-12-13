import type { RepoSummary, WorkspaceDiffSummary } from "@devspace/core";
import { Building2, ExternalLink, GitBranch, Github, Layers, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { DiffViewer } from "./components/DiffViewer.tsx";
import { McpConnectCard } from "./components/McpConnectCard.tsx";
import { OrgManager } from "./components/OrgManager.tsx";
import {
  authClient,
  fetchGitHubInstallations,
  fetchHealth,
  fetchRepos,
  fetchWorkspaceDiff,
  fetchWorkspaces,
  type GitHubInstallationsResponse,
  type HealthResponse,
  type WorkspaceRecord,
} from "./lib/api.ts";
import { ConsentPage } from "./pages/ConsentPage.tsx";
import { LoginPage } from "./pages/LoginPage.tsx";
import { WorkspaceDiffPage } from "./pages/WorkspaceDiffPage.tsx";

function DashboardView({ onOpenWorkspace }: { readonly onOpenWorkspace: (id: string) => void }) {
  const { data: session } = authClient.useSession();
  const { data: activeOrg } = authClient.useActiveOrganization();
  const [devToken, setDevToken] = useState("");
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [repos, setRepos] = useState<ReadonlyArray<RepoSummary>>([]);
  const [workspaces, setWorkspaces] = useState<ReadonlyArray<WorkspaceRecord>>([]);

  const [installations, setInstallations] = useState<GitHubInstallationsResponse>({
    installations: [],
    installUrl: null,
  });

  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [selectedDiff, setSelectedDiff] = useState<WorkspaceDiffSummary | null>(null);
  const [loading, setLoading] = useState(false);

  const loadData = async () => {
    setLoading(true);

    try {
      const [h, r, w, inst] = await Promise.all([
        fetchHealth().catch(() => null),
        fetchRepos(devToken),
        fetchWorkspaces(devToken),
        fetchGitHubInstallations(devToken),
      ]);

      setHealth(h);
      setRepos(r);
      setWorkspaces(w);
      setInstallations(inst);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [session?.user?.id, activeOrg?.id, devToken]);

  useEffect(() => {
    if (!selectedWorkspaceId) {
      setSelectedDiff(null);

      return;
    }

    void fetchWorkspaceDiff(selectedWorkspaceId, devToken).then(setSelectedDiff);
  }, [selectedWorkspaceId, devToken]);

  const handleGitHubSignIn = async () => {
    await authClient.signIn.social({
      provider: "github",
      callbackURL: window.location.origin,
    });
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
              <Layers className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-sm font-semibold tracking-tight">DevSpace v2</h1>
              <p className="text-xs text-zinc-500">Edge VFS + BYO GitHub CI Control Plane</p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1 text-xs text-zinc-300">
              <span className={`h-2 w-2 rounded-full ${health?.ok ? "bg-emerald-400" : "bg-amber-400"}`} />
              {health?.ok ? `MCP Online (${health.mode})` : "MCP Offline"}
            </span>

            {session?.user ? (
              <div className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs">
                <Building2 className="h-3.5 w-3.5 text-zinc-400" />
                <span>{activeOrg?.name ?? `${session.user.name}'s Workspace`}</span>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => void handleGitHubSignIn()}
                className="inline-flex items-center gap-2 rounded-lg bg-zinc-100 px-3.5 py-1.5 text-xs font-medium text-zinc-950 hover:bg-zinc-200"
              >
                <Github className="h-3.5 w-3.5" />
                Sign in with GitHub
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-6 py-8">
        <OrgManager installations={installations} onChanged={() => void loadData()} />

        <div className="grid gap-6 lg:grid-cols-3">
          <div className="lg:col-span-2">
            <McpConnectCard />
          </div>

          <section className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-5">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold">Local Dev Token (Optional)</h2>
            </div>
            <p className="mt-1.5 text-xs text-zinc-400">
              Paste <code className="text-zinc-200">DEVSPACE_DEV_TOKEN</code> from{" "}
              <code className="text-zinc-200">apps/mcp/.dev.vars</code> to inspect local workspaces without OAuth.
            </p>
            <input
              type="password"
              value={devToken}
              onChange={(event) => setDevToken(event.target.value)}
              placeholder="devspace_local_test_token"
              className="mt-3 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void loadData()}
              className="mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-700"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh State
            </button>
          </section>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
            <h2 className="text-sm font-semibold">Active Edge VFS Workspaces ({workspaces.length})</h2>
            <div className="mt-3 space-y-2">
              {workspaces.length === 0 ? (
                <p className="text-xs text-zinc-500">
                  No workspaces yet. Ask ChatGPT or Gemini to call <code className="text-zinc-300">open_workspace</code>.
                </p>
              ) : (
                workspaces.map((ws) => (
                  <div
                    key={ws.id}
                    className={`flex items-center justify-between rounded-lg border px-3.5 py-2.5 transition ${
                      selectedWorkspaceId === ws.id
                        ? "border-emerald-500/60 bg-emerald-500/10"
                        : "border-zinc-800 bg-zinc-950/60 hover:border-zinc-700"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedWorkspaceId(ws.id)}
                      className="flex-1 text-left"
                    >
                      <div className="font-mono text-xs font-medium text-zinc-100">{ws.repoFullName}</div>
                      <div className="mt-0.5 flex items-center gap-2 text-[11px] text-zinc-400">
                        <GitBranch className="h-3 w-3" />
                        <span>{ws.branchName}</span>
                        <span>• {ws.id}</span>
                      </div>
                    </button>
                    <div className="flex items-center gap-2">
                      <span className="rounded-full bg-zinc-800 px-2 py-0.5 font-mono text-[11px] text-zinc-300">
                        {ws.dirtyFilesCount} changed
                      </span>
                      <button
                        type="button"
                        title="Open full diff page"
                        onClick={() => onOpenWorkspace(ws.id)}
                        className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-5">
            <h2 className="text-sm font-semibold">Connected Repositories ({repos.length})</h2>
            <div className="mt-3 max-h-72 space-y-2 overflow-y-auto pr-1">
              {repos.length === 0 ? (
                <p className="text-xs text-zinc-500">
                  Sign in with GitHub or configure <code className="text-zinc-300">GITHUB_TOKEN</code> in{" "}
                  <code className="text-zinc-300">apps/mcp/.dev.vars</code> to browse repos.
                </p>
              ) : (
                repos.map((repo) => (
                  <div
                    key={repo.fullName}
                    className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-950/60 px-3.5 py-2"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs text-zinc-100">{repo.fullName}</div>
                      <div className="truncate text-[11px] text-zinc-500">{repo.description || repo.defaultBranch}</div>
                    </div>
                    <span className="ml-2 shrink-0 rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-300">
                      {repo.private ? "private" : "public"}
                    </span>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>

        {selectedDiff && (
          <section className="space-y-3">
            <h2 className="text-sm font-semibold">Live Workspace Diff ({selectedDiff.workspaceId})</h2>
            <DiffViewer diff={selectedDiff} />
          </section>
        )}
      </main>
    </div>
  );
}

export function App() {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", onPopState);

    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = (nextPath: string) => {
    window.history.pushState(null, "", nextPath);
    setPathname(nextPath);
  };

  if (pathname === "/login") {
    return <LoginPage />;
  }

  if (pathname === "/consent") {
    return <ConsentPage />;
  }

  if (pathname.startsWith("/workspaces/")) {
    const workspaceId = decodeURIComponent(pathname.slice("/workspaces/".length));

    return <WorkspaceDiffPage workspaceId={workspaceId} onBack={() => navigate("/")} />;
  }

  return <DashboardView onOpenWorkspace={(id) => navigate(`/workspaces/${encodeURIComponent(id)}`)} />;
}
