import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Github, TerminalSquare } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";

export const Route = createFileRoute("/login")({
  component: LoginRoute,
});

function LoginRoute() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tokenDraft, setTokenDraft] = useState("");
  const { setDevToken } = useDevToken();
  const navigate = useNavigate();

  const handleUseDevToken = (): void => {
    if (tokenDraft.trim().length === 0) {
      return;
    }

    setDevToken(tokenDraft.trim());
    void navigate({ to: "/" });
  };

  const handleGitHubSignIn = async (): Promise<void> => {
    setLoading(true);
    setError(null);

    try {
      const search = globalThis.location.search;

      const callbackURL = search.includes("client_id=")
        ? `${globalThis.location.origin}/consent${search}`
        : `${globalThis.location.origin}/`;

      const result = await authClient.signIn.social({
        provider: "github",
        callbackURL,
      });

      // Better Auth reports failures in the result instead of throwing.
      if (result.error) {
        setError(
          result.error.message ??
            "GitHub sign-in is unavailable. Check that the Worker has a GitHub OAuth client ID and secret.",
        );
        setLoading(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start GitHub sign-in.");
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm">
            <span className="flex size-7 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <TerminalSquare className="size-4" />
            </span>
            <span>DevSpace v2</span>
          </div>
          <CardTitle className="text-lg">Sign in to DevSpace</CardTitle>
          <CardDescription>
            Connect your GitHub account to hydrate repositories into Edge VFS workspaces and authorize MCP
            clients.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/15 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}
          <Button
            className="w-full"
            size="lg"
            disabled={loading}
            onClick={() => {
              void handleGitHubSignIn();
            }}
          >
            <Github />
            {loading ? "Redirecting to GitHub..." : "Continue with GitHub"}
          </Button>
          {import.meta.env.DEV && (
            <form
              className="space-y-2 border-t border-border pt-3"
              onSubmit={(event) => {
                event.preventDefault();
                handleUseDevToken();
              }}
            >
              <p className="text-xs text-muted-foreground">
                Local development: use the Worker's <code className="font-mono">DEVSPACE_DEV_TOKEN</code>.
              </p>
              <div className="flex gap-2">
                <Input
                  type="password"
                  placeholder="Dev token"
                  value={tokenDraft}
                  onChange={(event) => setTokenDraft(event.target.value)}
                />
                <Button type="submit" variant="outline">
                  Use token
                </Button>
              </div>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
