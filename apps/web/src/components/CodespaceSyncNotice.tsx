import { AlertTriangle, Cloud } from "lucide-react";
import type { CodespaceSyncFields, WorkspaceOwnershipView } from "@/lib/api";
import { relativeTime } from "@/lib/codespace";

function lastSynced(syncedAt: string | null | undefined): string {
  return syncedAt ? `last synced ${relativeTime(syncedAt, Date.now())}` : "never synced";
}

/**
 * Says that a diff is the last state synced back while the Codespace holds the workspace and, when
 * the status route gives one, the reason: why it still needs a wake, or what was lost. Reads only
 * what the diff and status routes return; it never asks the Codespace for more.
 */
export function CodespaceSyncNotice({
  codespaceHasNewerChanges,
  syncedAt,
  ownership,
}: CodespaceSyncFields & { readonly ownership?: WorkspaceOwnershipView | null }) {
  const reason = ownership?.reason ?? null;

  // Back on the edge with a reason: something the Codespace held did not make it back.
  if (!codespaceHasNewerChanges && reason) {
    return (
      <div role="status" className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-red-200">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
        <p>
          {reason} <span className="text-red-200/80">This diff is what the edge kept, {lastSynced(syncedAt)}.</span>
        </p>
      </div>
    );
  }

  if (!codespaceHasNewerChanges) {
    return null;
  }

  const waitingForWake = ownership?.owner === "needs_wake";

  return (
    <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
      <Cloud className="mt-0.5 size-3.5 shrink-0" />
      <div className="space-y-1">
        <p>
          {syncedAt
            ? `The Codespace has newer changes, last synced ${relativeTime(syncedAt, Date.now())}.`
            : "The Codespace has newer changes that have not been synced yet."}{" "}
          <span className="text-amber-200/80">
            {waitingForWake
              ? "This diff is the last synced state; the rest stays on the Codespace's disk until the next command that needs it wakes the Codespace."
              : "This diff is the last synced state; the rest is copied back when the Codespace next stops."}
          </span>
        </p>
        {reason && <p className="text-amber-200/80">Why: {reason}</p>}
      </div>
    </div>
  );
}
