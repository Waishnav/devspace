import { Github, Layers } from "lucide-react";
import { useState } from "react";
import { MCP_BASE_URL, authClient } from "../lib/api.ts";

export function LoginPage() {
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const params = new URLSearchParams(window.location.search);
  const isOAuthFlow = params.has("client_id") || params.has("sig") || params.has("redirect_uri");

  const handleGitHubSignIn = async () => {
    setSigningIn(true);
    setError(null);

    try {
      const callbackURL = isOAuthFlow
        ? `${MCP_BASE_URL.replace(/\/$/, "")}/api/auth/oauth2/authorize${window.location.search}`
        : window.location.origin;

      await authClient.signIn.social({
        provider: "github",
        callbackURL,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSigningIn(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 px-6 text-zinc-100">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900/80 p-8 shadow-xl">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
            <Layers className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight">Sign in to DevSpace v2</h1>
            <p className="text-xs text-zinc-400">Edge VFS + BYO GitHub CI for AI hosts</p>
          </div>
        </div>

        <p className="mt-5 text-sm leading-relaxed text-zinc-300">
          {isOAuthFlow
            ? "An external AI host (ChatGPT, Gemini, or Claude) wants to connect to your DevSpace workspaces. Sign in with GitHub to review and approve access."
            : "Sign in with GitHub to create your Personal Org automatically, invite teammates, and connect your AI hosts over remote MCP."}
        </p>

        {error && (
          <div className="mt-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        <button
          type="button"
          disabled={signingIn}
          onClick={() => void handleGitHubSignIn()}
          className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-zinc-100 px-4 py-2.5 text-sm font-medium text-zinc-950 transition hover:bg-zinc-200 disabled:opacity-60"
        >
          <Github className="h-4 w-4" />
          {signingIn ? "Redirecting to GitHub..." : "Continue with GitHub"}
        </button>

        <p className="mt-4 text-center text-[11px] text-zinc-500">
          GitHub tokens stay strictly on the DevSpace host and are never exposed inside VFS shells.
        </p>
      </div>
    </div>
  );
}
