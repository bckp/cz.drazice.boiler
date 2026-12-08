import { MonitorError, asMonitorError } from "./errors";

type State<T> =
  | { state: "idle" | "working" | "pin" }
  | { state: "error"; code: string }
  | { state: "done"; result: T };

export class Pairing<T> {
  private status: State<T> = { state: "idle" };
  private wait?: {
    resolve: (pin: string) => void;
    reject: (error: MonitorError) => void;
  };
  private readonly abort = new AbortController();

  get state(): State<T> {
    return this.status;
  }

  start(
    task: (pin: () => Promise<string>, signal: AbortSignal) => Promise<T>,
  ): void {
    if (
      this.abort.signal.aborted ||
      this.status.state === "working" ||
      this.status.state === "pin" ||
      this.status.state === "done"
    )
      throw new MonitorError("busy");
    this.status = { state: "working" };
    void task(() => {
      if (this.abort.signal.aborted)
        return Promise.reject(new MonitorError("disconnected"));
      this.status = { state: "pin" };
      return new Promise<string>((resolve, reject) => {
        this.wait = { resolve, reject };
      });
    }, this.abort.signal)
      .then(
        (result) => {
          this.status = { state: "done", result };
        },
        (error) => {
          this.status = { state: "error", code: asMonitorError(error).code };
        },
      )
      .finally(() => {
        this.wait = undefined;
      });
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
    this.status = { state: "working" };
    this.wait.resolve(pin);
    this.wait = undefined;
  }

  cancel(): void {
    this.abort.abort();
    this.wait?.reject(new MonitorError("disconnected"));
    this.wait = undefined;
  }
}
