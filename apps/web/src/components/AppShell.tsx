import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  Building2,
  ChevronDown,
  FolderGit2,
  LayoutDashboard,
  LogIn,
  TerminalSquare,
  UserCircle2,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { authClient, fetchHealth } from "@/lib/api";
import { cn } from "@/lib/utils";

interface OrgListItem {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

export function AppShell(props: { readonly children: ReactNode }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const queryClient = useQueryClient();
  const { data: session } = authClient.useSession();
  const { data: activeOrg } = authClient.useActiveOrganization();
  const { data: orgList } = authClient.useListOrganizations();
  const [orgMenuOpen, setOrgMenuOpen] = useState(false);

  const healthQuery = useQuery({
    queryKey: ["health"],
    queryFn: fetchHealth,
    refetchInterval: 30_000,
  });

  // SAFETY: Better Auth organization list returns OrgListItem[].
  const orgs = (orgList ?? []) as ReadonlyArray<OrgListItem>;

  const handleSwitchOrg = async (organizationId: string): Promise<void> => {
    setOrgMenuOpen(false);
    await authClient.organization.setActive({ organizationId });
    await queryClient.invalidateQueries();
  };

  const navItems = [
    { to: "/", label: "Overview", icon: LayoutDashboard, exact: true },
    { to: "/repos", label: "Repositories", icon: FolderGit2, exact: false },
  ] as const;

  const settingsItems = [
    { to: "/settings/org", label: "Organization", icon: Building2 },
    { to: "/settings/account", label: "Account", icon: UserCircle2 },
  ] as const;

  const isActive = (to: string, exact?: boolean): boolean => {
    if (exact) {
      return pathname === to;
    }

    return pathname === to || pathname.startsWith(`${to}/`);
  };

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      <aside className="flex w-60 shrink-0 flex-col border-r border-sidebar-border bg-sidebar">
        <div className="flex h-13 items-center justify-between px-4 border-b border-sidebar-border">
          <Link to="/" className="flex items-center gap-2 font-semibold tracking-tight text-sm text-foreground">
            <span className="flex size-6 items-center justify-center rounded-md bg-primary text-primary-foreground">
              <TerminalSquare className="size-3.5" />
            </span>
            <span>DevSpace</span>
          </Link>
          <Badge variant="outline" className="font-mono text-[10px]">
            v2
          </Badge>
        </div>

        <div className="p-3">
          <div className="relative">
            <button
              type="button"
              onClick={() => setOrgMenuOpen((prev) => !prev)}
              className="flex w-full items-center justify-between rounded-md border border-sidebar-border bg-card/60 px-2.5 py-2 text-left text-xs transition-colors hover:bg-sidebar-accent cursor-pointer"
            >
              <div className="min-w-0">
                <div className="truncate font-medium text-foreground">
                  {activeOrg?.name ?? "Personal Workspace"}
                </div>
                <div className="truncate font-mono text-[10px] text-muted-foreground">
                  {activeOrg?.slug ?? "local-dev"}
                </div>
              </div>
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
            </button>

            {orgMenuOpen && (
              <div className="absolute left-0 right-0 top-full z-20 mt-1 rounded-md border border-border bg-popover p-1 shadow-lg">
                {orgs.length > 0 ? (
                  orgs.map((org) => (
                    <button
                      key={org.id}
                      type="button"
                      onClick={() => {
                        void handleSwitchOrg(org.id);
                      }}
                      className={cn(
                        "flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent cursor-pointer",
                        activeOrg?.id === org.id && "bg-accent text-accent-foreground font-medium",
                      )}
                    >
                      <span className="truncate">{org.name}</span>
                    </button>
                  ))
                ) : (
                  <div className="px-2 py-1.5 text-[11px] text-muted-foreground">
                    Sign in to switch organizations
                  </div>
                )}
                <Separator className="my-1" />
                <Link
                  to="/settings/org"
                  onClick={() => setOrgMenuOpen(false)}
                  className="block rounded-sm px-2 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  Manage organizations…
                </Link>
              </div>
            )}
          </div>
        </div>

        <nav className="flex-1 space-y-5 px-3 py-1">
          <div className="space-y-0.5">
            <div className="px-2 pb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              Workspace
            </div>
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.to, item.exact);

              return (
                <Link
                  key={item.to}
                  to={item.to}
                  className={cn(
                    "flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                    active
                      ? "bg-sidebar-accent text-sidebar-accent-foreground"
                      : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" />
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </div>

          <div className="space-y-0.5">
            <div className="px-2 pb-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
              Settings
            </div>
            {settingsItems.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.to);

              return (
                <Link
                  key={item.to}
                  to={item.to}
                  className={cn(
                    "flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors",
                    active
                      ? "bg-sidebar-accent text-sidebar-accent-foreground"
                      : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" />
                  <span>{item.label}</span>
                </Link>
              );
            })}
          </div>
        </nav>

        <div className="border-t border-sidebar-border p-3 space-y-2.5">
          <div className="flex items-center justify-between px-1 text-[11px]">
            <span className="text-muted-foreground">Edge MCP</span>
            {healthQuery.data?.ok ? (
              <span className="inline-flex items-center gap-1.5 text-emerald-400">
                <span className="size-1.5 rounded-full bg-emerald-400" />
                Online
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-amber-400">
                <span className="size-1.5 rounded-full bg-amber-400" />
                Offline
              </span>
            )}
          </div>

          {session?.user ? (
            <Link
              to="/settings/account"
              className="flex items-center gap-2 rounded-md border border-sidebar-border bg-card/50 px-2.5 py-2 text-xs hover:bg-sidebar-accent transition-colors"
            >
              <UserCircle2 className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-foreground">
                  {session.user.name || session.user.email}
                </div>
                <div className="truncate text-[10px] text-muted-foreground">{session.user.email}</div>
              </div>
            </Link>
          ) : (
            <Link to="/login" className="block">
              <Button variant="outline" className="w-full justify-start">
                <LogIn />
                Sign in with GitHub
              </Button>
            </Link>
          )}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-8">{props.children}</main>
      </div>
    </div>
  );
}
