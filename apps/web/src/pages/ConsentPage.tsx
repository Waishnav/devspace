import { CheckCircle2, ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import { useState } from "react";
import { authClient, submitOAuthConsent } from "../lib/api.ts";

const SCOPE_DESCRIPTIONS = new Map<string, string>([
  ["openid", "Verify your DevSpace identity"],
  ["profile", "Read your name and GitHub username"],
  ["email", "Read your account email"],
  ["offline_access", "Keep the MCP connection active with refresh tokens"],
  ["mcp:read", "Open Edge VFS workspaces and read repository files"],
  ["mcp:write", "Edit files in VFS, run devspace verify on CI, and open PRs via gh"],
]);

export function ConsentPage() {
  const { data: session } = authClient.useSession();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const params = new URLSearchParams(window.location.search);
  const clientId = params.get("client_id") ?? "Remote AI Host";
  const rawScope = params.get("scope") ?? "openid profile mcp:read mcp:write";

  const scopes = rawScope
    .split(/\s+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  const handleDecision = async (accept: boolean) => {
    setSubmitting(true);
    setError(null);

    try {
      const result = await submitOAuthConsent({ accept, scope: rawScope });

      if (result.error) {
        setError(result.error);
        setSubmitting(false);

        return;
      }

      if (result.url) {
        window.location.href = result.url;

        return;
      }

      window.location.href = "/";
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 px-6 text-zinc-100">
      <div className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900/80 p-8 shadow-xl">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight">Authorize MCP Connection</h1>
            <p className="font-mono text-xs text-zinc-400">Client: {clientId}</p>
          </div>
        </div>

        <p className="mt-4 text-sm text-zinc-300">
          {session?.user
            ? `Signed in as ${session.user.name}. Approve access so this AI host can use your DevSpace Edge VFS workspaces and CI verification loop.`
            : "Review the requested permissions below to authorize this AI host."}
        </p>

        <div className="mt-5 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4">
          <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Requested Permissions
          </div>
          <ul className="mt-3 space-y-2 text-xs text-zinc-300">
            {scopes.map((scope) => (
              <li key={scope} className="flex items-start gap-2">
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <div>
                  <span className="font-mono text-zinc-100">{scope}</span>
                  <span className="text-zinc-500"> — {SCOPE_DESCRIPTIONS.get(scope) ?? "OAuth scope"}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>

        {error && (
          <div className="mt-4 flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="mt-6 flex items-center gap-3">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleDecision(false)}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-sm font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-60"
          >
            <XCircle className="h-4 w-4" />
            Deny
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleDecision(true)}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:opacity-60"
          >
            <CheckCircle2 className="h-4 w-4" />
            {submitting ? "Authorizing..." : "Approve Access"}
          </button>
        </div>
      </div>
    </div>
  );
}
