import { env } from "cloudflare:workers";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { planGitPush } from "../src/git-push.ts";
import { buildWorkspaceDoName } from "../src/workspace-rpc.ts";

const branch = fc.constantFrom("main", "feature/x", "devspace/ws_1", "devspace-verify/ws_1", "fix");

type Refspec =
  | { readonly kind: "branch"; readonly name: string }
  | { readonly kind: "head" }
  | { readonly kind: "map"; readonly src: string; readonly dst: string; readonly plus: boolean }
  | { readonly kind: "delete"; readonly dst: string }
  | { readonly kind: "tag" };

const refspec = fc.oneof(
  branch.map((name): Refspec => ({ kind: "branch", name })),
  fc.constant<Refspec>({ kind: "head" }),
  fc.record({ kind: fc.constant("map" as const), src: fc.oneof(branch, fc.constant("HEAD")), dst: branch, plus: fc.boolean() }),
  branch.map((dst): Refspec => ({ kind: "delete", dst })),
  fc.constant<Refspec>({ kind: "tag" }),
);

const render = (spec: Refspec): string => {
  switch (spec.kind) {
    case "branch":
      return spec.name;
    case "head":
      return "HEAD";
    case "map":
      return `${spec.plus ? "+" : ""}${spec.src}:${spec.dst}`;
    case "delete":
      return `:${spec.dst}`;
    case "tag":
      return "refs/tags/v1";
  }
};

describe("workspace git push", () => {
  it("pushes exactly the branch the command names to the branch it names, or refuses", () => {
    fc.assert(
      fc.property(
        branch,
        fc.option(fc.constantFrom("origin", "upstream"), { nil: undefined }),
        fc.option(refspec, { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        (current, remote, spec, force, upstream) => {
          const positionals = remote === undefined ? [] : [remote, ...(spec === undefined ? [] : [render(spec)])];
          const args = [...(force ? ["--force"] : []), ...(upstream ? ["-u"] : []), ...positionals];
          const plan = planGitPush(args, current);

          // git's own reading of the command.
          const named = remote === undefined || spec === undefined ? undefined : spec;
          const local = named?.kind === "branch" ? named.name : named?.kind === "map" && named.src !== "HEAD" ? named.src : current;
          const target = named?.kind === "map" ? named.dst : local;

          const refused =
            remote === "upstream" ||
            named?.kind === "delete" ||
            named?.kind === "tag" ||
            target.startsWith("devspace-verify/");

          if (refused) {
            expect(plan.ok, args.join(" ")).toBe(false);

            return;
          }

          expect(plan, args.join(" ")).toEqual({
            ok: true,
            localRef: local,
            remoteRef: target,
            force: force || (named?.kind === "map" && named.plus),
          });
        },
      ),
    );
  });

  it("refuses in the workspace shell with one line naming what is supported, instead of pushing something else", async () => {
    const stub = env.WORKSPACE_DO.getByName(buildWorkspaceDoName("org_push", "ws_push"));

    const opened = await stub.hydrateFromSnapshot({
      operationId: "op_push",
      workspaceId: "ws_push",
      organizationId: "org_push",
      userId: "user_push",
      repo: "acme/app",
      baseRef: "main",
      baseSha: "1".repeat(40),
      skippedFilesCount: 0,
      files: [{ path: "README.md", content: "# app\n" }],
    });

    expect(opened.ok).toBe(true);

    for (const command of [
      "git push origin HEAD:devspace-verify/x",
      "git push upstream",
      "git push origin a b",
      "git push --force-with-lease",
      "git push origin :old-branch",
    ]) {
      const result = await stub.execBash({ organizationId: "org_push", command, githubToken: "ghu_test" });

      expect(result.ok).toBe(true);

      if (result.ok) {
        expect(result.exitCode, command).toBe(1);
        expect(result.stderr, command).toMatch(/^git push refused: /);
        expect(result.stdout, command).not.toContain("Pushed");
      }
    }
  });
});
