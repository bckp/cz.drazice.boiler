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
  ) {
    super(code);
  }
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
