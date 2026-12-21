import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { deleteWorkspace } from "@/lib/api";
import { useDevToken } from "@/lib/dev-token";

/** Deletes a workspace after an inline confirmation; its uncommitted edge changes are lost. */
export function DeleteWorkspaceButton({
  workspaceId,
  onDeleted,
}: {
  readonly workspaceId: string;
  readonly onDeleted?: () => void;
}) {
  const { devToken } = useDevToken();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  // `disabled` only applies after a re-render; this ref stops a fast double click sending two DELETEs.
  const inFlight = useRef(false);

  const deleteMutation = useMutation({
    mutationFn: () => deleteWorkspace(workspaceId, devToken),
    onSettled: () => {
      inFlight.current = false;
    },
    onSuccess: async () => {
      setConfirming(false);
      onDeleted?.();
      await queryClient.invalidateQueries({ queryKey: ["workspaces"] });
    },
  });

  if (!confirming) {
    return (
      <Button variant="ghost" size="sm" className="text-muted-foreground" aria-label={`Delete workspace ${workspaceId}`} onClick={() => setConfirming(true)}>
        <Trash2 />
        Delete
      </Button>
    );
  }

  return (
    // Takes a full row of a wrapping flex parent so the confirmation never squeezes its siblings.
    <div className="order-last flex basis-full flex-wrap items-center justify-end gap-2">
      <span className="text-[11px] text-muted-foreground">
        {deleteMutation.error
          ? `Delete failed: ${deleteMutation.error.message}`
          : "Unpushed changes will be lost."}
      </span>
      <Button
        variant="destructive"
        size="sm"
        disabled={deleteMutation.isPending}
        onClick={() => {
          if (inFlight.current) {
            return;
          }

          inFlight.current = true;
          deleteMutation.mutate();
        }}
      >
        {deleteMutation.isPending ? "Deleting..." : "Delete workspace"}
      </Button>
      <Button variant="outline" size="sm" disabled={deleteMutation.isPending} onClick={() => setConfirming(false)}>
        Cancel
      </Button>
    </div>
  );
}
