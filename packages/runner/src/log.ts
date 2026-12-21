export type LogValue = string | number | boolean | null;

export type LogFields = Readonly<Record<string, LogValue>>;

export interface Logger {
  info(event: string, fields: LogFields): void;
  warn(event: string, fields: LogFields): void;
  error(event: string, fields: LogFields): void;
}

/**
 * JSON lines on stderr. Callers never pass the runner token; as a backstop,
 * every occurrence of a registered secret is replaced before a line is written.
 */
export function createLogger(secrets: ReadonlyArray<string>, write: (line: string) => void = (line) => process.stderr.write(line)): Logger {
  const redact = (line: string) =>
    secrets.reduce((text, secret) => (secret.length > 0 ? text.split(secret).join("[redacted]") : text), line);

  const log = (level: string) => (event: string, fields: LogFields) => {
    write(redact(`${JSON.stringify({ at: new Date().toISOString(), level, event, ...fields })}\n`));
  };

  return { info: log("info"), warn: log("warn"), error: log("error") };
}
