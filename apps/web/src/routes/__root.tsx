import { HeadContent, Outlet, Scripts, createRootRoute, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";
import { AppShell } from "@/components/AppShell";
import { authClient } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";
import appCss from "@/styles.css?url";

const STANDALONE_ROUTES = new Set(["/login", "/consent"]);

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "DevSpace — Edge VFS Control Plane" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&display=swap",
      },
    ],
  }),
  component: RootDocument,
});

/**
 * Keeps the dashboard shell hidden until the visitor is signed in. This only
 * decides what to render; every data route is authorized again by the Worker.
 * A local dev token counts as signed in on dev builds only.
 */
function AuthGate(props: { readonly children: ReactNode }) {
  const { data: session, isPending } = authClient.useSession();
  const { devToken, ready } = useDevToken();
  const navigate = useNavigate();

  const hasDevToken = import.meta.env.DEV && devToken.trim().length > 0;
  const signedIn = Boolean(session?.user) || hasDevToken;
  const resolved = ready && !isPending;

  useEffect(() => {
    if (resolved && !signedIn) {
      void navigate({ to: "/login", replace: true });
    }
  }, [resolved, signedIn, navigate]);

  if (!resolved || !signedIn) {
    return null;
  }

  return <>{props.children}</>;
}

function RootDocument() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const isStandalone = STANDALONE_ROUTES.has(pathname);

  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
      </head>
      <body className="min-h-screen bg-background text-foreground antialiased">
        {isStandalone ? (
          <Outlet />
        ) : (
          <AuthGate>
            <AppShell>
              <Outlet />
            </AppShell>
          </AuthGate>
        )}
        <Scripts />
      </body>
    </html>
  );
}
