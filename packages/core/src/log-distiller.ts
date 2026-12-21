const ANSI_PATTERN = /\u001b\[[0-9;]*[a-zA-Z]/g;
const GHA_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\s+/;

const HIGH_SIGNAL_PATTERNS: ReadonlyArray<RegExp> = [
  /##\[error\]/i,
  /\berror TS\d+:/,
  /\bFAIL\b/,
  /\bAssertionError\b/,
  /\bExpected\b.*?\bReceived\b/i,
  /^\s*×\s+/,
  /^\s*✗\s+/,
  /^\s*E\s+assert\b/,
  /\bSyntaxError\b|\bTypeError\b|\bReferenceError\b/,
  /\berror\[E\d+\]:/,
  /^\s*\d+\s*:\s*\d+\s+error\b/i,
  /Command failed with exit code \d+/i,
  /Process completed with exit code [1-9]\d*/i,
  /^\s*at\s+.*:\d+:\d+/,
  /\S+\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|css|json):\d+(:\d+)?/,
  // TAP (node --test, tap, ...): the failing test's name and its assertion fields.
  /^not ok \d+\b/,
  /^\s*(actual|expected|operator|location):\s/,
];

const NOISE_PATTERNS: ReadonlyArray<RegExp> = [
  /^##\[group\]/,
  /^##\[endgroup\]/,
  /^Progress:\s+resolved/,
  /^Packages:\s+[+-]\d+/,
  /^Download(ing|ed)\s+/i,
  /^\s*Run\s+actions\//,
  /^Post job cleanup/,
  /^Cleaning up orphan processes/,
  /^Complete job name:/,
  /^\[command\]/,
];

export interface DistillLogOptions {
  readonly maxLines?: number;
  readonly contextAfterMatch?: number;
}

function cleanLogLine(rawLine: string): string {
  return rawLine
    .replace(ANSI_PATTERN, "")
    .replace(GHA_TIMESTAMP_PATTERN, "")
    .replace(/\r$/, "");
}

function isNoiseLine(line: string): boolean {
  if (line.trim().length === 0) {
    return true;
  }

  for (const pattern of NOISE_PATTERNS) {
    if (pattern.test(line)) {
      return true;
    }
  }

  return false;
}

function isHighSignalLine(line: string): boolean {
  for (const pattern of HIGH_SIGNAL_PATTERNS) {
    if (pattern.test(line)) {
      return true;
    }
  }

  return false;
}

export function distillCiLog(rawLog: string, options?: DistillLogOptions): string {
  const maxLines = options?.maxLines ?? 30;
  const contextAfter = options?.contextAfterMatch ?? 1;
  const rawLines = rawLog.split("\n");
  const cleanedLines: string[] = [];

  for (const rawLine of rawLines) {
    cleanedLines.push(cleanLogLine(rawLine));
  }

  const selected: string[] = [];
  const seen = new Set<string>();
  let trailingContext = 0;

  for (const line of cleanedLines) {
    if (selected.length >= maxLines) {
      break;
    }

    if (isNoiseLine(line)) {
      continue;
    }

    const matched = isHighSignalLine(line);

    if (matched) {
      trailingContext = contextAfter;
    } else if (trailingContext > 0) {
      trailingContext -= 1;
    } else {
      continue;
    }

    const normalizedKey = line.trim();

    if (seen.has(normalizedKey)) {
      continue;
    }

    seen.add(normalizedKey);
    selected.push(line.length > 220 ? `${line.slice(0, 217)}...` : line);
  }

  if (selected.length > 0) {
    return selected.join("\n");
  }

  const tailLines: string[] = [];

  for (let index = cleanedLines.length - 1; index >= 0 && tailLines.length < maxLines; index -= 1) {
    const line = cleanedLines[index];

    if (line && !isNoiseLine(line)) {
      tailLines.push(line.length > 220 ? `${line.slice(0, 217)}...` : line);
    }
  }

  tailLines.reverse();

  return tailLines.length > 0 ? tailLines.join("\n") : "(empty CI log)";
}

/**
 * The last lines a `devspace verify --cmd` command printed, from a GitHub Actions job log. A step's
 * output starts after the `##[endgroup]` closing its `##[group]Run ...` header and ends where the
 * next step's header (or job cleanup) begins. The command step is the one whose script runs
 * `$DEVSPACE_CMD`. Returns null when the log has no such step.
 */
export function extractCommandOutputTail(rawLog: string, maxLines = 30): string | null {
  const lines = rawLog.split("\n").map(cleanLogLine);
  const header = lines.findIndex((line) => line.startsWith("##[group]Run ") && line.includes("$DEVSPACE_CMD"));

  if (header === -1) {
    return null;
  }

  const endGroup = lines.findIndex((line, index) => index > header && line.startsWith("##[endgroup]"));
  const start = endGroup === -1 ? header + 1 : endGroup + 1;

  const nextStep = lines.findIndex(
    (line, index) => index >= start && (line.startsWith("##[group]Run ") || line.startsWith("Post job cleanup")),
  );

  const output = lines.slice(start, nextStep === -1 ? lines.length : nextStep);

  while (output.length > 0 && (output.at(-1) ?? "").trim().length === 0) {
    output.pop();
  }

  const tail = output.slice(-maxLines).map((line) => (line.length > 220 ? `${line.slice(0, 217)}...` : line));

  return tail.length > 0 ? tail.join("\n") : "(the command printed nothing)";
}
