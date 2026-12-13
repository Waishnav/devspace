import { ArrowLeft, GitBranch, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { DiffViewer } from "../components/DiffViewer.tsx";
import { fetchWorkspaceStatus, type WorkspaceStatusResponse } from "../lib/api.ts";

export function WorkspaceDiffPage({
  workspaceId,
  onBack,
}: {
  readonly workspaceId: string;
  readonly onBack: () => void;
}) {
  const [status, setStatus] = useState<WorkspaceStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);

    try {
      const data = await fetchWorkspaceStatus(workspaceId, "");

      if (!data) {
        setError(`Workspace "${workspaceId}" was not found or has not been hydrated yet.`);
      } else {
        setStatus(data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [workspaceId]);

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      <header className="border-b border-zinc-800/80 bg-zinc-950/90 px-6 py-4">
        <div className="mx-auto flex max-w-6xl items-center justify-between">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Dashboard
            </button>
            <div>
              <h1 className="font-mono text-sm font-semibold">{workspaceId}</h1>
              {status && (
                <div className="flex items-center gap-2 text-xs text-zinc-400">
                  <span>{status.metadata.repo}</span>
                  <span>•</span>
                  <GitBranch className="h-3 w-3" />
                  <span>{status.metadata.branchName}</span>
                </div>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-8">
        {loading && !status && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-8 text-center text-sm text-zinc-400">
            Loading Edge VFS diff...
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-6 text-sm text-rose-200">
            {error}
          </div>
        )}

        {status && <DiffViewer diff={status.diff} />}
      </main>
    </div>
  );
}
