import { asMonitorError, deadline, MonitorError } from "./errors";

const HOMEY_OPERATION_MS = 5_000;
const MAX_RETRY_MS = 60_000;

export class ProjectionUpdates {
  private readonly pending = new Set<string>();
  private readonly failures = new Map<string, { count: number; at: number }>();
  private closed = false;
  retryAt = Infinity;

  constructor(
    private readonly change: () => void,
    private readonly report: (error: MonitorError) => void,
  ) {}

  forget(operation: string): void {
    this.failures.delete(operation);
  }

  fail(operation: string, schedule = true): void {
    if (this.closed) return;
    const count = (this.failures.get(operation)?.count ?? 0) + 1;
    const at =
      Date.now() + Math.min(MAX_RETRY_MS, 1_000 * 2 ** Math.min(count - 1, 6));
    this.failures.set(operation, { count, at });
    if (schedule) this.retryAt = Math.min(this.retryAt, at);
    this.report(new MonitorError("transport", operation));
  }

  async publish(
    operation: string,
    run: () => Promise<unknown>,
    retry = true,
  ): Promise<boolean> {
    if (this.closed || this.pending.has(operation)) return false;
    const at = this.failures.get(operation)?.at;
    if (at !== undefined && at > Date.now()) {
      this.retryAt = Math.min(this.retryAt, at);
      return false;
    }

    this.pending.add(operation);
    let timedOut = false;
    const raw = Promise.resolve().then(run);
    const release = () => {
      this.pending.delete(operation);
      if (timedOut && retry && !this.closed) this.change();
    };
    void raw.then(release, release);
    try {
      await deadline(raw, HOMEY_OPERATION_MS, operation);
      this.forget(operation);
      return true;
    } catch (error) {
      timedOut =
        asMonitorError(error).code === "timeout" && this.pending.has(operation);
      if (retry) this.fail(operation, !timedOut);
      else if (!this.closed)
        this.report(new MonitorError("transport", operation));
      return false;
    }
  }

  close(): void {
    this.closed = true;
    this.failures.clear();
  }
}
