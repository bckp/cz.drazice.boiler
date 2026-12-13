export type ErrorCode =
  | "transport"
  | "timeout"
  | "disconnected"
  | "protocol"
  | "gatt"
  | "identity"
  | "pin_required"
  | "pin_invalid"
  | "rejected"
  | "paused"
  | "busy"
  | "backoff"
  | "duplicate"
  | "not_found"
  | "temperature_range"
  | "manual_mode_required"
  | "invalid_mode"
  | "quick_action_mode"
  | "invalid_setting"
  | "program_range"
  | "holiday_range"
  | "firmware_unsupported"
  | "write_unconfirmed"
  | "storage";

export class MonitorError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly detail?: string,
    readonly sdkCode?: string,
  ) {
    super(code);
  }
}

export function bleError(error: unknown, operation: string): MonitorError {
  if (error instanceof MonitorError) return error;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  const message = error instanceof Error ? error.message : "";
  const safeCode = [code, message].find(
    (value): value is string =>
      typeof value === "string" &&
      /^(?:BT_[A-Z_]{1,40}|E(?:TIMEDOUT|BUSY|IO|CONNRESET))$/.test(value),
  );
  const timedOut =
    safeCode === "BT_TIMEOUT" ||
    safeCode === "ETIMEDOUT" ||
    /\b(?:BT[_ -]|Bluetooth )?timeout\b/i.test(message);
  return new MonitorError(
    timedOut ? "timeout" : "transport",
    `${operation}:sdk`,
    safeCode,
  );
}

export function asMonitorError(error: unknown): MonitorError {
  return error instanceof MonitorError ? error : new MonitorError("transport");
}

export function deadline<T>(
  operation: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    operation,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new MonitorError("timeout", label)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
