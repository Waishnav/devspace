import { Building2, ExternalLink, Plus, UserPlus } from "lucide-react";
import { useState } from "react";
import { authClient, type GitHubInstallationsResponse } from "../lib/api.ts";

export function OrgManager({
  installations,
  onChanged,
}: {
  readonly installations: GitHubInstallationsResponse;
  readonly onChanged: () => void;
}) {
  const { data: session } = authClient.useSession();
  const { data: orgs } = authClient.useListOrganizations();
  const { data: activeOrg } = authClient.useActiveOrganization();

  const [newOrgName, setNewOrgName] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!session?.user) {
    return null;
  }

  const handleSwitchOrg = async (organizationId: string) => {
    setBusy(true);
    setStatusMessage(null);

    try {
      await authClient.organization.setActive({ organizationId });
      setStatusMessage("Switched active organization.");
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const handleCreateOrg = async () => {
    const trimmed = newOrgName.trim();

    if (trimmed.length === 0) {
      return;
    }

    setBusy(true);
    setStatusMessage(null);

    try {
      const slug = `${trimmed
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")}-${Math.random().toString(36).slice(2, 6)}`;

      const created = await authClient.organization.create({
        name: trimmed,
        slug,
      });

      if (created.data?.id) {
        await authClient.organization.setActive({ organizationId: created.data.id });
      }

      setNewOrgName("");
      setStatusMessage(`Created team "${trimmed}".`);
      onChanged();
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInviteMember = async () => {
    const email = inviteEmail.trim();

    if (email.length === 0 || !activeOrg?.id) {
      return;
    }

    setBusy(true);
    setStatusMessage(null);

    try {
      await authClient.organization.inviteMember({
        organizationId: activeOrg.id,
        email,
        role: inviteRole,
      });
      setInviteEmail("");
      setStatusMessage(`Invitation sent to ${email} (${inviteRole}).`);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Building2 className="h-4 w-4 text-emerald-400" />
          <h2 className="text-sm font-semibold">Organization &amp; Team Access</h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            disabled={busy}
            value={activeOrg?.id ?? orgs?.[0]?.id ?? ""}
            onChange={(event) => void handleSwitchOrg(event.target.value)}
            className="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 focus:border-emerald-500 focus:outline-none"
          >
            {(orgs ?? []).map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))}
          </select>

          {installations.installUrl && (
            <a
              href={installations.installUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {installations.installations.length > 0 ? "Manage GitHub App" : "Install GitHub App"}
            </a>
          )}
        </div>
      </div>

      <div className="mt-4 grid gap-4 md:grid-cols-2">
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3.5">
          <div className="text-xs font-medium text-zinc-300">Create Team Organization</div>
          <div className="mt-2 flex gap-2">
            <input
              type="text"
              value={newOrgName}
              onChange={(event) => setNewOrgName(event.target.value)}
              placeholder="Acme Engineering"
              className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleCreateOrg()}
              className="inline-flex items-center gap-1 rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-medium text-zinc-950 hover:bg-zinc-200 disabled:opacity-60"
            >
              <Plus className="h-3.5 w-3.5" />
              Create
            </button>
          </div>
        </div>

        <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3.5">
          <div className="text-xs font-medium text-zinc-300">Invite Teammate</div>
          <div className="mt-2 flex gap-2">
            <input
              type="email"
              value={inviteEmail}
              onChange={(event) => setInviteEmail(event.target.value)}
              placeholder="teammate@company.com"
              className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
            />
            <select
              value={inviteRole}
              onChange={(event) => setInviteRole(event.target.value === "admin" ? "admin" : "member")}
              className="rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-xs text-zinc-200"
            >
              <option value="member">member</option>
              <option value="admin">admin</option>
            </select>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleInviteMember()}
              className="inline-flex items-center gap-1 rounded-lg bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-60"
            >
              <UserPlus className="h-3.5 w-3.5" />
              Invite
            </button>
          </div>
        </div>
      </div>

      {statusMessage && (
        <div className="mt-3 text-xs text-emerald-300">{statusMessage}</div>
      )}
    </section>
  );
}
