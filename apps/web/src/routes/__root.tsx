import { HeadContent, Outlet, Scripts, createRootRoute, useRouterState } from "@tanstack/react-router";
import { AppShell } from "@/components/AppShell";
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

function RootDocument() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const isStandalone = STANDALONE_ROUTES.has(pathname);

  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
      </head>
      <body className="min-h-screen bg-background text-foreground antialiased">
        {isStandalone ? <Outlet /> : <AppShell><Outlet /></AppShell>}
        <Scripts />
      </body>
    </html>
  );
}
