import { useQueryClient } from "@tanstack/react-query";
import { Link, createFileRoute } from "@tanstack/react-router";
import { KeyRound, LogIn, LogOut, UserCircle2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { authClient } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";

export const Route = createFileRoute("/settings/account")({
  component: AccountSettingsRoute,
});

function AccountSettingsRoute() {
  const queryClient = useQueryClient();
  const { data: session } = authClient.useSession();
  const { devToken, setDevToken } = useDevToken();
  const [tokenInput, setTokenInput] = useState(devToken);
  const [savedNotice, setSavedNotice] = useState(false);

  const handleSaveToken = (event: FormEvent): void => {
    event.preventDefault();
    setDevToken(tokenInput.trim());
    setSavedNotice(true);
    void queryClient.invalidateQueries();
    setTimeout(() => setSavedNotice(false), 1800);
  };

  const handleSignOut = async (): Promise<void> => {
    await authClient.signOut();
    await queryClient.invalidateQueries();
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Account Settings</h1>
        <p className="text-xs text-muted-foreground">
          Manage your GitHub session and local development authentication token.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <UserCircle2 className="size-4 text-muted-foreground" />
            GitHub Session
          </CardTitle>
          <CardDescription>
            Authenticated via Better Auth GitHub OAuth. Your personal token is stored server-side and never
            exposed inside the Edge VFS shell.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {session?.user ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-foreground">
                    {session.user.name || "GitHub User"}
                  </span>
                  <Badge variant="success">Signed in</Badge>
                </div>
                <div className="font-mono text-xs text-muted-foreground">{session.user.email}</div>
              </div>
              <Button
                variant="outline"
                onClick={() => {
                  void handleSignOut();
                }}
              >
                <LogOut />
                Sign out
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-muted-foreground">
                You are not currently signed in with a browser session.
              </p>
              <Link to="/login">
                <Button>
                  <LogIn />
                  Sign in with GitHub
                </Button>
              </Link>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="size-4 text-muted-foreground" />
            Local Dev Bearer Token
          </CardTitle>
          <CardDescription>
            For local testing against <code className="font-mono">wrangler dev</code> without GitHub OAuth
            credentials, paste your <code className="font-mono">DEVSPACE_DEV_TOKEN</code> value here. Stored in
            your browser&apos;s <code className="font-mono">localStorage</code> only.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSaveToken} className="flex flex-wrap items-center gap-2">
            <Input
              type="password"
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              placeholder="Paste DEVSPACE_DEV_TOKEN..."
              className="flex-1 min-w-60 font-mono"
            />
            <Button type="submit">{savedNotice ? "Saved" : "Save Token"}</Button>
            {devToken.length > 0 && (
              <Button
                variant="outline"
                onClick={() => {
                  setTokenInput("");
                  setDevToken("");
                  void queryClient.invalidateQueries();
                }}
              >
                Clear
              </Button>
            )}
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
