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
  /\S+\.(ts|tsx|js|jsx|py|rs|go|css|json):\d+(:\d+)?/,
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
