/**
 * `pnpm telemetry:report [file] [--json]`: the routing report over Worker log
 * lines, read from a file or stdin. Unrelated lines are ignored. Definitions are
 * in apps/mcp/src/routing-report.ts.
 */
import { readFileSync } from "node:fs";
import { computeRoutingReport, formatRoutingReport, parseReportEvents } from "../src/routing-report.ts";

const args = process.argv.slice(2);
const json = args.includes("--json");
const file = args.find((arg) => !arg.startsWith("--"));
const text = readFileSync(file ?? 0, "utf8");
const report = computeRoutingReport(parseReportEvents(text));

process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatRoutingReport(report));
