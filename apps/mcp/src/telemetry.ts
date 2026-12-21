export type TelemetryOrigin = "request" | "mcp" | "alarm" | "rpc";

export interface CostTelemetryEvent {
  readonly event: string;
  readonly operationId?: string;
  readonly objectId?: string;
  readonly organizationId?: string;
  readonly origin: TelemetryOrigin;
  readonly rowsRead?: number;
  readonly rowsWritten?: number;
  readonly databaseSize?: number;
  readonly dirtyFiles?: number;
  readonly filesHydrated?: number;
  readonly externalCalls?: number;
  readonly elapsedMs?: number;
  readonly nextAlarmAt?: string | null;
  readonly terminalReason?: string;
  readonly error?: string;
}

export function logCostEvent(payload: CostTelemetryEvent): void {
  const record = {
    timestamp: new Date().toISOString(),
    ...payload,
  };

  if (payload.error) {
    console.error(JSON.stringify(record));

    return;
  }

  console.log(JSON.stringify(record));
}
