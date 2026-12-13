import { createFileRoute } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { submitOAuthConsent } from "@/lib/api";

export const Route = createFileRoute("/consent")({
  component: ConsentRoute,
});

function ConsentRoute() {
  const [clientId, setClientId] = useState("MCP Client");
  const [scope, setScope] = useState("openid profile email offline_access");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(globalThis.location.search);
    setClientId(params.get("client_id") ?? "MCP Client");
    setScope(params.get("scope") ?? "openid profile email offline_access");
  }, []);

  const scopes = scope
    .split(/\s+/)
    .filter((entry) => entry.length > 0);

  const handleDecision = async (accept: boolean): Promise<void> => {
    setSubmitting(true);
    setError(null);
    const result = await submitOAuthConsent({ accept, scope });

    if (result.error) {
      setError(result.error);
      setSubmitting(false);

      return;
    }

    if (result.url) {
      globalThis.location.href = result.url;

      return;
    }

    setError("Authorization server did not return a redirect URL.");
    setSubmitting(false);
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <Card className="w-full max-w-md">
        <CardHeader className="space-y-2">
          <div className="flex items-center gap-2 text-emerald-400">
            <ShieldCheck className="size-4" />
            <span className="text-xs font-medium uppercase tracking-wider">OAuth 2.1 Authorization</span>
          </div>
          <CardTitle className="text-lg">Authorize MCP Client</CardTitle>
          <CardDescription>
            <span className="font-mono text-foreground">{clientId}</span> is requesting access to your DevSpace
            Edge VFS workspaces and connected repositories.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              Requested Scopes
            </div>
            <div className="flex flex-wrap gap-1.5">
              {scopes.map((entry) => (
                <Badge key={entry} variant="secondary" className="font-mono">
                  {entry}
                </Badge>
              ))}
            </div>
          </div>

          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/15 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button
              variant="outline"
              disabled={submitting}
              onClick={() => {
                void handleDecision(false);
              }}
            >
              Deny
            </Button>
            <Button
              disabled={submitting}
              onClick={() => {
                void handleDecision(true);
              }}
            >
              {submitting ? "Authorizing..." : "Approve Access"}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
