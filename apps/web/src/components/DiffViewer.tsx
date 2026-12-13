import type { WorkspaceDiffSummary } from "@devspace/core";
import { FileCode2 } from "lucide-react";

export function DiffViewer({ diff }: { readonly diff: WorkspaceDiffSummary }) {
  if (diff.files.length === 0) {
    return (
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-6 text-center text-sm text-zinc-400">
        Working tree is clean — no uncommitted VFS changes yet.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/80 px-4 py-2.5 text-xs">
        <div className="font-mono text-zinc-200">
          {diff.repo} <span className="text-zinc-500">@ {diff.baseRef}</span>
        </div>
        <div className="flex items-center gap-3 font-mono">
          <span className="text-zinc-400">{diff.files.length} file(s)</span>
          <span className="text-emerald-400">+{diff.totalAdditions}</span>
          <span className="text-rose-400">-{diff.totalDeletions}</span>
        </div>
      </div>

      {diff.files.map((file) => {
        const lines = file.patch.split("\n");

        return (
          <div key={file.path} className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950">
            <div className="flex items-center justify-between border-b border-zinc-800 bg-zinc-900/70 px-4 py-2 text-xs">
              <div className="flex items-center gap-2 font-mono text-zinc-200">
                <FileCode2 className="h-3.5 w-3.5 text-zinc-400" />
                <span>{file.path}</span>
                <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase text-zinc-400">
                  {file.kind}
                </span>
              </div>
              <div className="font-mono">
                <span className="mr-2 text-emerald-400">+{file.additions}</span>
                <span className="text-rose-400">-{file.deletions}</span>
              </div>
            </div>
            <pre className="overflow-x-auto p-3 font-mono text-xs leading-5">
              {lines.map((line, idx) => {
                const isAdd = line.startsWith("+") && !line.startsWith("+++");
                const isDel = line.startsWith("-") && !line.startsWith("---");
                const isHunk = line.startsWith("@@");

                const rowClass = isAdd
                  ? "bg-emerald-500/10 text-emerald-200"
                  : isDel
                    ? "bg-rose-500/10 text-rose-200"
                    : isHunk
                      ? "bg-sky-500/10 text-sky-300"
                      : "text-zinc-400";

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
