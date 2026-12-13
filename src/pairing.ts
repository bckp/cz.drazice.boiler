import { MonitorError, asMonitorError } from "./errors";

export type State<T> =
  | { state: "idle" | "working" | "pin" | "authorizing" | "reading" }
  | { state: "error"; code: string }
  | { state: "done"; result: T };

export class Pairing<T> {
  private status: State<T> = { state: "idle" };
  private wait?: {
    resolve: (pin: string) => void;
    reject: (error: MonitorError) => void;
  };
  private readonly abort = new AbortController();

  constructor(
    private readonly changed: (status: State<T>) => void = () => {},
  ) {}

  get state(): State<T> {
    return this.status;
  }

  start(
    task: (pin: () => Promise<string>, signal: AbortSignal) => Promise<T>,
  ): void {
    if (
      this.abort.signal.aborted ||
      (this.status.state !== "idle" && this.status.state !== "error")
    )
      throw new MonitorError("busy");
    this.update({ state: "working" });
    void task(() => {
      if (this.abort.signal.aborted)
        return Promise.reject(new MonitorError("disconnected"));
      return new Promise<string>((resolve, reject) => {
        this.wait = { resolve, reject };
        this.update({ state: "pin" });
      });
    }, this.abort.signal).then(
      (result) => {
        this.wait = undefined;
        this.update({ state: "done", result });
      },
      (error) => {
        this.wait = undefined;
        this.update({ state: "error", code: asMonitorError(error).code });
      },
    );
  }

  submit(pin: unknown): void {
    if (!this.wait || this.status.state !== "pin")
      throw new MonitorError("pin_required");
    if (
      typeof pin !== "string" ||
      !/^\d{1,10}$/.test(pin) ||
      Number(pin) > 0xffffffff
    ) {
      throw new MonitorError("pin_invalid");
    }
    const { resolve } = this.wait;
    this.wait = undefined;
    this.update({ state: "authorizing" });
    resolve(pin);
  }

  authenticated(): void {
    if (!this.abort.signal.aborted) this.update({ state: "reading" });
  }

  private update(status: State<T>): void {
    this.status = status;
    if (!this.abort.signal.aborted) this.changed(status);
  }

  cancel(): void {
    this.abort.abort();
    this.wait?.reject(new MonitorError("disconnected"));
    this.wait = undefined;
  }
}
