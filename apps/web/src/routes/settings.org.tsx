import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Building2, ExternalLink, Github, Plus, UserPlus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { authClient, fetchGitHubInstallations } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";

export const Route = createFileRoute("/settings/org")({
  component: OrgSettingsRoute,
});

interface OrgListItem {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

function OrgSettingsRoute() {
  const { devToken } = useDevToken();
  const queryClient = useQueryClient();
  const { data: activeOrg } = authClient.useActiveOrganization();
  const { data: orgList } = authClient.useListOrganizations();
  const [newOrgName, setNewOrgName] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const installationsQuery = useQuery({
    queryKey: ["github-installations", devToken, activeOrg?.id],
    queryFn: () => fetchGitHubInstallations(devToken),
  });

  // SAFETY: Better Auth organization list returns OrgListItem[].
  const orgs = (orgList ?? []) as ReadonlyArray<OrgListItem>;

  const handleCreateOrg = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const trimmed = newOrgName.trim();

    if (trimmed.length === 0) {
      return;
    }

    setBusy(true);
    setStatusMessage(null);

    const slug = trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");

    const created = await authClient.organization.create({
      name: trimmed,
      slug: slug || `org-${Date.now().toString(36)}`,
    });

    if (created.error) {
      setStatusMessage(created.error.message ?? "Could not create organization.");
    } else {
      setNewOrgName("");
      setStatusMessage(`Created organization "${trimmed}".`);
      await queryClient.invalidateQueries();
    }

    setBusy(false);
  };

  const handleSwitchOrg = async (organizationId: string): Promise<void> => {
    setBusy(true);
    setStatusMessage(null);
    const result = await authClient.organization.setActive({ organizationId });

    if (result.error) {
      setStatusMessage(result.error.message ?? "Could not switch organization.");
    } else {
      setStatusMessage("Active organization updated.");
      await queryClient.invalidateQueries();
    }

    setBusy(false);
  };

  const handleInvite = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const email = inviteEmail.trim();

    if (email.length === 0 || !activeOrg?.id) {
      return;
    }

    setBusy(true);
    setStatusMessage(null);

    const result = await authClient.organization.inviteMember({
      email,
      role: inviteRole,
      organizationId: activeOrg.id,
    });

    if (result.error) {
      setStatusMessage(result.error.message ?? "Could not invite teammate.");
    } else {
      setInviteEmail("");
      setStatusMessage(`Invited ${email} as ${inviteRole}.`);
    }

    setBusy(false);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Organization Settings</h1>
        <p className="text-xs text-muted-foreground">
          Manage your active organization, team memberships, and GitHub App repository access.
        </p>
      </div>

      {statusMessage && (
        <div className="rounded-md border border-border bg-secondary/60 px-3.5 py-2.5 text-xs text-foreground">
          {statusMessage}
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Building2 className="size-4 text-muted-foreground" />
            Organizations
          </CardTitle>
          <CardDescription>
            Every user gets a Personal Org on first GitHub login. Create a Team Org to share repositories and
            Edge VFS workspaces across teammates.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {orgs.length > 0 && (
            <div className="divide-y divide-border rounded-md border border-border">
              {orgs.map((org) => {
                const isCurrent = activeOrg?.id === org.id;

                return (
                  <div key={org.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-foreground">{org.name}</div>
                      <div className="font-mono text-[11px] text-muted-foreground">{org.slug}</div>
                    </div>
                    {isCurrent ? (
                      <Badge variant="success">Active</Badge>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          void handleSwitchOrg(org.id);
                        }}
                      >
                        Switch
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <form
            onSubmit={(event) => {
              void handleCreateOrg(event);
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <Input
              value={newOrgName}
              onChange={(event) => setNewOrgName(event.target.value)}
              placeholder="New team organization name (e.g. Acme Engineering)"
              className="flex-1 min-w-56"
            />
            <Button type="submit" disabled={busy || newOrgName.trim().length === 0}>
              <Plus />
              Create Organization
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <UserPlus className="size-4 text-muted-foreground" />
            Invite Teammates
          </CardTitle>
          <CardDescription>
            Invite collaborators to{" "}
            <span className="font-medium text-foreground">{activeOrg?.name ?? "your active organization"}</span>{" "}
            with <code className="font-mono">member</code> or <code className="font-mono">admin</code> RBAC roles.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={(event) => {
              void handleInvite(event);
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <Input
              type="email"
              value={inviteEmail}
              onChange={(event) => setInviteEmail(event.target.value)}
              placeholder="teammate@company.com"
              className="flex-1 min-w-56"
            />
            <select
              value={inviteRole}
              onChange={(event) => setInviteRole(event.target.value === "admin" ? "admin" : "member")}
              className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground"
            >
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
            <Button type="submit" disabled={busy || !activeOrg?.id || inviteEmail.trim().length === 0}>
              Send Invite
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Github className="size-4 text-muted-foreground" />
            GitHub App Installations
          </CardTitle>
          <CardDescription>
            Install the DevSpace GitHub App on personal or team GitHub organizations to grant scoped repository
            hydration and CI verification access.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {installationsQuery.data && installationsQuery.data.installations.length > 0 ? (
            <div className="divide-y divide-border rounded-md border border-border">
              {installationsQuery.data.installations.map((inst) => (
                <div key={inst.id} className="flex items-center justify-between px-3.5 py-2.5 text-xs">
                  <div>
                    <div className="font-mono font-medium text-foreground">{inst.accountLogin}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {inst.accountType} · Installation #{inst.installationId}
                    </div>
                  </div>
                  <Badge variant="success">Connected</Badge>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              No GitHub App installations linked to this organization yet.
            </p>
          )}

          {installationsQuery.data?.installUrl ? (
            <a
              href={installationsQuery.data.installUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-input bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent"
            >
              Install DevSpace GitHub App
              <ExternalLink className="size-3" />
            </a>
          ) : (
            <p className="text-[11px] text-muted-foreground">
              Set <code className="font-mono">GITHUB_APP_SLUG</code> on the MCP Worker to enable one-click GitHub
              App installation links.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
