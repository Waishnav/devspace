/**
 * The bash supervisor that keeps devspace-runner alive inside a Codespace: it restarts the
 * runner after a crash (any non-zero exit), waiting 1s, then 2s, 4s ... up to 60s, and back to
 * 1s after a run that lasted 5 minutes. An intentional exit is final: the runner exits 0 only
 * when DevSpace told it to shut down, it went idle, or it was signalled, and restarting it then
 * would reconnect a runner to a Codespace that is stopping. The next start of the Codespace
 * starts a new supervisor (postStartCommand).
 *
 * Paths come from the environment (`DEVSPACE_RUNNER_NODE`, `DEVSPACE_RUNNER_BUNDLE`), never the
 * command line, so `pkill -f devspace-runner.mjs` kills the runner and not its supervisor.
 * `DEVSPACE_SUPERVISOR_INITIAL_DELAY_SECONDS` / `..._MAX_DELAY_SECONDS` exist for tests.
 */
export function runnerSupervisorScript(): string {
  return `#!/usr/bin/env bash
set -u
initial="\${DEVSPACE_SUPERVISOR_INITIAL_DELAY_SECONDS:-1}"
max="\${DEVSPACE_SUPERVISOR_MAX_DELAY_SECONDS:-60}"
delay="$initial"
trap 'kill "$child" 2>/dev/null; exit 0' TERM INT
while :; do
  started=$(date +%s)
  "$DEVSPACE_RUNNER_NODE" "$DEVSPACE_RUNNER_BUNDLE" &
  child=$!
  wait "$child"
  code=$?
  if [ "$code" -eq 0 ]; then
    echo "[supervisor] $(date -u +%FT%TZ) runner exited cleanly; not restarting"
    exit 0
  fi
  if [ $(( $(date +%s) - started )) -ge 300 ]; then delay="$initial"; fi
  echo "[supervisor] $(date -u +%FT%TZ) runner exited ($code); restarting in \${delay}s"
  sleep "$delay"
  delay=$(awk -v d="$delay" -v m="$max" 'BEGIN { n = d * 2; print (n > m ? m : n) }')
done
`;
}

/**
 * Installs the supervisor in `$dir` and starts it detached, for `start.sh` (the devcontainer's
 * postStartCommand). Expects `dir`, `log` and the `DEVSPACE_RUNNER_*` variables exported.
 *
 * The devcontainer CLI kills the lifecycle command's process group the moment the command
 * returns. A background child that has not yet called setsid() is still in that group and dies
 * with it, silently (seen live: a fresh Codespace's runner never logged a line). So this returns
 * only once the supervisor leads its own session.
 */
export function runnerLaunchScript(): string {
  return `supervisor="$dir/supervise.sh"
cat > "$supervisor" <<'DEVSPACE_SUPERVISOR'
${runnerSupervisorScript()}DEVSPACE_SUPERVISOR

if pgrep -f "$supervisor" >/dev/null 2>&1; then
  echo "[bootstrap] the runner's supervisor is already running"
else
  nohup setsid bash "$supervisor" </dev/null >>"$log" 2>&1 &
  pid=$!

  for _ in $(seq 1 50); do
    [ "$(ps -o sid= -p "$pid" 2>/dev/null | tr -d ' ')" = "$pid" ] && break
    sleep 0.1
  done

  echo "[bootstrap] runner supervised (supervisor pid $pid, session $(ps -o sid= -p "$pid" 2>/dev/null | tr -d ' '))"
fi
`;
}
