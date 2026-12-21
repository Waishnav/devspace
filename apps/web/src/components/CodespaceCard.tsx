import type { RepoComputeConfig, RepoComputeConfigPatch } from "@devspace/core";
import { CODESPACE_MACHINES, REPO_COMPUTE_BOUNDS } from "@devspace/core/compute-policy";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, ExternalLink, Loader2, Play, RotateCcw, Square, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ApiError,
  type CodespaceActionRequest,
  type RepoWithSettings,
  fetchCodespace,
  runCodespaceAction,
  updateRepoSettings,
} from "@/lib/api";
import {
  CODESPACE_MACHINE_LABELS,
  type CodespaceAction,
  type CodespacePhase,
  type CodespaceStatus,
  actionLabel,
  autoStopText,
  hasIdleTimer,
  codespacePhase,
  isDestructive,
  offeredActions,
  policyLine,
  statusPollInterval,
  usageLine,
} from "@/lib/codespace";
import { useDevToken } from "@/lib/dev-token";

const PHASE_BADGE: Record<CodespacePhase, { readonly label: string; readonly variant: BadgeProps["variant"] }> = {
  not_created: { label: "Not created", variant: "secondary" },
  starting: { label: "Starting", variant: "warning" },
  running: { label: "Running", variant: "success" },
  stopped: { label: "Stopped (warm disk)", variant: "outline" },
  error: { label: "Status unavailable", variant: "destructive" },
};

const ACTION_ICON: Record<CodespaceAction, ReactNode> = {
  start: <Play />,
  stop: <Square />,
  rebuild: <RotateCcw />,
  delete: <Trash2 />,
};

const PENDING_LABEL: Record<CodespaceAction, string> = {
  start: "Starting...",
  stop: "Stopping...",
  rebuild: "Rebuilding...",
  delete: "Deleting...",
};

const REFUSED_LABEL: Record<CodespaceAction, string> = {
  start: "Not started",
  stop: "Not stopped",
  rebuild: "Not rebuilt",
  delete: "Not deleted",
};

/** A clock for the auto-stop countdown; ticks only while something on screen counts down. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) {
      return;
    }

    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);

    return () => clearInterval(timer);
  }, [active]);

  return now;
}

/**
 * The repository's pooled Codespace: what it is doing, what it costs, and the outcome buttons.
 * Reads only the status route, which never starts anything; it is polled only while a start is
 * under way and once after the idle deadline.
 */
export function CodespaceCard({ repo, canEditSettings }: { readonly repo: RepoWithSettings; readonly canEditSettings: boolean }) {
  const { devToken } = useDevToken();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState<"rebuild" | "delete" | null>(null);
  // Workspaces the server refused to discard without asking: their changes exist only in the Codespace.
  const [codespaceOnly, setCodespaceOnly] = useState<ReadonlyArray<string>>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // `disabled` only applies after a re-render; this ref stops a fast double click sending two requests.
  const inFlight = useRef(false);

  const statusQuery = useQuery({
    queryKey: ["codespace", repo.fullName, devToken],
    queryFn: () => fetchCodespace(repo, devToken),
    refetchInterval: (query) => {
      const data = query.state.data;

      return statusPollInterval(codespacePhase(data?.codespace, query.state.status === "error"), data?.codespace.idleStopAt, Date.now());
    },
  });

  const actionMutation = useMutation({
    mutationFn: (request: CodespaceActionRequest) => runCodespaceAction(repo, request, devToken),
    onSuccess: () => {
      setConfirming(null);
      setCodespaceOnly([]);
    },
    onError: (error, request) => {
      // The route names what a forced delete or rebuild would discard: ask again, naming it.
      if (error instanceof ApiError && error.codespaceOnlyChanges.length > 0 && (request.action === "rebuild" || request.action === "delete")) {
        setCodespaceOnly(error.codespaceOnlyChanges);
      }
    },
    onSettled: async () => {
      inFlight.current = false;
      await queryClient.invalidateQueries({ queryKey: ["codespace", repo.fullName] });
    },
  });

  const data = statusQuery.data;
  const status = data?.codespace;
  const settings = data?.settings ?? repo.settings;
  const phase = codespacePhase(status, statusQuery.isError && !data);
  const capReached = status !== undefined && status.secondsUsedToday >= settings.codespaceDailyHoursCap * 3600;
  // Ticks only for a countdown on screen: the auto-stop, or the cap's reset.
  const now = useNow((phase === "running" && hasIdleTimer(status?.idleStopAt)) || capReached);
  const usage = status ? usageLine(status.secondsUsedToday, settings.codespaceDailyHoursCap, now) : null;

  const send = (request: CodespaceActionRequest) => {
    if (inFlight.current) {
      return;
    }

    inFlight.current = true;
    actionMutation.mutate(request);
  };

  const onAction = (action: CodespaceAction) => {
    if (isDestructive(action)) {
      actionMutation.reset();
      setCodespaceOnly([]);
      setConfirming(action === "rebuild" ? "rebuild" : "delete");

      return;
    }

    setConfirming(null);
    send({ action: action === "start" ? "start" : "stop" });
  };

  const pendingAction = actionMutation.isPending ? actionMutation.variables.action : null;
  const actionError = actionMutation.error && codespaceOnly.length === 0 ? actionMutation.error : null;

  return (
    <section aria-label={`Codespace for ${repo.fullName}`} className="space-y-2.5 rounded-md border border-border bg-background/60 px-3 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-[11px] font-medium text-foreground">Codespace</span>
          {phase ? (
            <Badge variant={PHASE_BADGE[phase].variant}>
              {phase === "starting" && <Loader2 className="size-3 animate-spin" />}
              {PHASE_BADGE[phase].label}
            </Badge>
          ) : (
            <span className="text-[11px] text-muted-foreground">Loading...</span>
          )}
          {phase && status && <PhaseDetail phase={phase} status={status} settings={settings} now={now} />}
          {phase === "error" && (
            <span className="text-[11px] text-destructive">
              {statusQuery.error instanceof ApiError ? statusQuery.error.message : "Could not reach DevSpace to read it."}
            </span>
          )}
        </div>
        {status?.githubUrl && (
          <a
            href={status.githubUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
          >
            Open on GitHub
            <ExternalLink className="size-3" />
          </a>
        )}
      </div>

      <div className="space-y-0.5 text-[11px] text-muted-foreground">
        <div>{policyLine(settings)}</div>
        {usage && <div className={usage.capReached ? "text-amber-300" : undefined}>{usage.text}</div>}
      </div>

      {phase === "error" && (
        <Button variant="outline" size="sm" disabled={statusQuery.isFetching} onClick={() => void statusQuery.refetch()}>
          {statusQuery.isFetching ? "Checking..." : "Try again"}
        </Button>
      )}

      {canEditSettings && phase && phase !== "error" && (
        <div className="flex flex-wrap items-center gap-2">
          {offeredActions(phase, capReached).map((action) => (
            <Button
              key={action}
              size="sm"
              variant={action === "delete" ? "ghost" : action === "start" ? "default" : "outline"}
              className={action === "delete" ? "text-muted-foreground" : undefined}
              disabled={actionMutation.isPending}
              aria-pressed={confirming === action}
              onClick={() => onAction(action)}
            >
              {pendingAction === action ? <Loader2 className="animate-spin" /> : ACTION_ICON[action]}
              {pendingAction === action ? PENDING_LABEL[action] : actionLabel(action, phase)}
            </Button>
          ))}
        </div>
      )}

      {confirming && status && (
        <DestructiveConfirmation
          action={confirming}
          status={status}
          codespaceOnly={codespaceOnly}
          pending={actionMutation.isPending}
          onConfirm={() => send({ action: confirming, discardCodespaceChanges: codespaceOnly.length > 0 })}
          onCancel={() => {
            setConfirming(null);
            setCodespaceOnly([]);
            actionMutation.reset();
          }}
        />
      )}

      {actionError instanceof ApiError && actionError.stillStopping ? (
        // A wait, not a failure: GitHub is finishing the last stop.
        <p role="status" className="text-[11px] text-muted-foreground">
          {actionError.message}
        </p>
      ) : actionError && actionMutation.variables && (
        <p role="alert" className="text-[11px] text-destructive">
          {REFUSED_LABEL[actionMutation.variables.action]}:{" "}
          {actionError instanceof ApiError ? actionError.message : "could not reach DevSpace."}
        </p>
      )}

      {canEditSettings ? (
        <div>
          <button
            type="button"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((open) => !open)}
            className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
          >
            {settingsOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            Codespace settings
          </button>
          {settingsOpen && <CodespaceSettingsForm repo={repo} settings={settings} />}
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">Only organization owners or admins can start, stop or change this Codespace.</p>
      )}
    </section>
  );
}

function PhaseDetail({
  phase,
  status,
  settings,
  now,
}: {
  readonly phase: CodespacePhase;
  readonly status: CodespaceStatus;
  readonly settings: RepoComputeConfig;
  readonly now: number;
}) {
  const text = (() => {
    switch (phase) {
      case "not_created":
        return "None yet. The first command that needs a machine creates one on your GitHub account (about a minute), or warm it up now.";
      case "starting":
        return "Billing has started; usually ready in under a minute.";
      case "running":
        return `Billing per minute; ${autoStopText(status.idleStopAt, settings.codespaceIdleMinutes, now)}.`;
      case "stopped":
        return `No compute cost; its disk keeps dependencies warm and costs storage until it is deleted after ${settings.codespaceRetentionDays} ${settings.codespaceRetentionDays === 1 ? "day" : "days"} stopped.`;
      case "error":
        return null;
    }
  })();

  return text ? <span className="text-[11px] text-muted-foreground">{text}</span> : null;
}

function DestructiveConfirmation({
  action,
  status,
  codespaceOnly,
  pending,
  onConfirm,
  onCancel,
}: {
  readonly action: "rebuild" | "delete";
  readonly status: CodespaceStatus;
  readonly codespaceOnly: ReadonlyArray<string>;
  readonly pending: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const consequence =
    action === "delete"
      ? "Deletes the Codespace and its disk: storage cost drops to $0, and installed dependencies and caches are lost. The next command that needs a machine creates a new one."
      : "Deletes the Codespace and creates a clean one from the default branch. Installed dependencies and caches are lost, and the new one bills from its first boot.";

  const open = status.workspaces.length;

  return (
    <div role="alertdialog" aria-label={`Confirm ${action}`} className="space-y-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
      <p className="text-[11px] text-foreground">{consequence}</p>
      {codespaceOnly.length > 0 ? (
        <p className="text-[11px] text-red-300">
          {codespaceOnly.length === 1 ? "Workspace " : "Workspaces "}
          <span className="font-mono">{codespaceOnly.join(", ")}</span>
          {codespaceOnly.length === 1 ? " has" : " have"} changes that exist only in the Codespace and could not be copied
          back. Continuing discards them.
        </p>
      ) : (
        open > 0 && (
          <p className="text-[11px] text-muted-foreground">
            {open === 1 ? "1 workspace is open in it; its" : `${open} workspaces are open in it; their`} changes are copied
            back first, and you are asked again if any cannot be.
          </p>
        )
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="destructive" size="sm" disabled={pending} onClick={onConfirm}>
          {pending
            ? action === "delete"
              ? "Deleting..."
              : "Rebuilding..."
            : codespaceOnly.length > 0
              ? `Discard changes and ${action}`
              : action === "delete"
                ? "Delete Codespace"
                : "Rebuild Codespace"}
        </Button>
        <Button variant="outline" size="sm" disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

type SettingsDraft = Pick<RepoComputeConfig, "codespaceMachine" | "codespaceIdleMinutes" | "codespaceRetentionDays" | "codespaceDailyHoursCap">;

const NUMERIC_FIELDS = [
  { key: "codespaceIdleMinutes", label: "Stop after idle (minutes)" },
  { key: "codespaceRetentionDays", label: "Delete after stopped (days)" },
  { key: "codespaceDailyHoursCap", label: "Daily cap (hours)" },
] as const;

function CodespaceSettingsForm({ repo, settings }: { readonly repo: RepoWithSettings; readonly settings: RepoComputeConfig }) {
  const { devToken } = useDevToken();
  const queryClient = useQueryClient();

  const [draft, setDraft] = useState<Record<keyof SettingsDraft, string>>(() => ({
    codespaceMachine: settings.codespaceMachine,
    codespaceIdleMinutes: String(settings.codespaceIdleMinutes),
    codespaceRetentionDays: String(settings.codespaceRetentionDays),
    codespaceDailyHoursCap: String(settings.codespaceDailyHoursCap),
  }));

  const inFlight = useRef(false);

  const saveMutation = useMutation({
    mutationFn: (patch: RepoComputeConfigPatch) => updateRepoSettings(repo, patch, devToken),
    onSettled: async () => {
      inFlight.current = false;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["repos"] }),
        queryClient.invalidateQueries({ queryKey: ["codespace", repo.fullName] }),
      ]);
    },
  });

  // Only what changed is sent; a value outside the API's bounds is refused here rather than clamped.
  const patch: Record<string, string | number> = {};
  const invalid: string[] = [];

  if (draft.codespaceMachine !== settings.codespaceMachine) {
    patch.codespaceMachine = draft.codespaceMachine;
  }

  for (const field of NUMERIC_FIELDS) {
    const bounds = REPO_COMPUTE_BOUNDS[field.key];
    const value = Number(draft[field.key]);

    if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
      invalid.push(`${field.label}: ${bounds.min} to ${bounds.max}`);
    } else if (value !== settings[field.key]) {
      patch[field.key] = value;
    }
  }

  const dirty = Object.keys(patch).length > 0;

  return (
    <form
      className="mt-2 space-y-2.5 rounded-md border border-border px-3 py-2.5"
      onSubmit={(event) => {
        event.preventDefault();

        if (inFlight.current || !dirty || invalid.length > 0) {
          return;
        }

        inFlight.current = true;
        // SAFETY: patch holds only RepoComputeConfigPatch keys, each validated against its bounds above.
        saveMutation.mutate(patch as RepoComputeConfigPatch);
      }}
    >
      <div className="grid gap-2.5 sm:grid-cols-4">
        <label className="space-y-1 text-[11px] text-muted-foreground">
          <span>Machine</span>
          <select
            value={draft.codespaceMachine}
            onChange={(event) => setDraft({ ...draft, codespaceMachine: event.target.value })}
            className="flex h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
          >
            {CODESPACE_MACHINES.map((machine) => (
              <option key={machine} value={machine}>
                {CODESPACE_MACHINE_LABELS[machine]}
              </option>
            ))}
          </select>
        </label>
        {NUMERIC_FIELDS.map((field) => (
          <label key={field.key} className="space-y-1 text-[11px] text-muted-foreground">
            <span>{field.label}</span>
            <Input
              type="number"
              inputMode="numeric"
              min={REPO_COMPUTE_BOUNDS[field.key].min}
              max={REPO_COMPUTE_BOUNDS[field.key].max}
              step={1}
              value={draft[field.key]}
              onChange={(event) => setDraft({ ...draft, [field.key]: event.target.value })}
            />
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!dirty || invalid.length > 0 || saveMutation.isPending}>
          {saveMutation.isPending ? "Saving..." : "Save"}
        </Button>
        <span className="text-[11px] text-muted-foreground">
          Changes apply from the next start, not to a Codespace running now. Machine size and auto-delete are set when
          a Codespace is created: Rebuild to apply them to an existing one.
        </span>
      </div>
      {invalid.length > 0 && <p className="text-[11px] text-destructive">Allowed: {invalid.join("; ")}.</p>}
      {saveMutation.error && <p className="text-[11px] text-destructive">Not saved: {saveMutation.error.message}</p>}
      {saveMutation.isSuccess && !dirty && <p className="text-[11px] text-muted-foreground">Saved.</p>}
    </form>
  );
}
