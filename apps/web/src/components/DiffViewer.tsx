import type { WorkspaceDiffSummary } from "@devspace/core";
import { FileCode2 } from "lucide-react";

export function DiffViewer({ diff }: { readonly diff: WorkspaceDiffSummary }) {
  if (diff.files.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card p-6 text-center text-sm text-muted-foreground">
        Working tree is clean — no uncommitted VFS changes yet.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-4 py-2.5 text-xs">
        <div className="font-mono text-foreground">
          {diff.repo} <span className="text-muted-foreground">@ {diff.baseRef}</span>
        </div>
        <div className="flex items-center gap-3 font-mono">
          <span className="text-muted-foreground">{diff.files.length} file(s)</span>
          <span className="text-diff-added">+{diff.totalAdditions}</span>
          <span className="text-diff-removed">-{diff.totalDeletions}</span>
        </div>
      </div>

      {diff.files.map((file) => {
        const lines = file.patch.split("\n");

        return (
          <div key={file.path} className="overflow-hidden rounded-xl border border-border bg-background">
            <div className="flex items-center justify-between border-b border-border bg-card px-4 py-2 text-xs">
              <div className="flex items-center gap-2 font-mono text-foreground">
                <FileCode2 className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{file.path}</span>
                <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                  {file.kind}
                </span>
              </div>
              <div className="font-mono">
                <span className="mr-2 text-diff-added">+{file.additions}</span>
                <span className="text-diff-removed">-{file.deletions}</span>
              </div>
            </div>
            <pre className="overflow-x-auto p-3 font-mono text-xs leading-5">
              {lines.map((line, idx) => {
                const isAdd = line.startsWith("+") && !line.startsWith("+++");
                const isDel = line.startsWith("-") && !line.startsWith("---");
                const isHunk = line.startsWith("@@");

                const rowClass = isAdd
                  ? "bg-diff-added/10 text-diff-added"
                  : isDel
                    ? "bg-diff-removed/10 text-diff-removed"
                    : isHunk
                      ? "bg-diff-hunk/10 text-diff-hunk"
                      : "text-muted-foreground";

                return (
                  <div key={`${file.path}-${idx}`} className={`px-2 ${rowClass}`}>
                    {line.length > 0 ? line : " "}
                  </div>
                );
              })}
            </pre>
          </div>
        );
      })}
    </div>
  );
}
