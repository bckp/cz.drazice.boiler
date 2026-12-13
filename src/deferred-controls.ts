import type Homey from "homey";
import type { HeaterSetting } from "./codec";
import { MonitorError, asMonitorError } from "./errors";

const OFFLINE_CONTROL_MS = 5 * 60_000;
export type Control =
  | Extract<HeaterSetting, { type: "mode" }>
  | { type: "target"; temperature: number };
type ControlRequest = { control: Control; expires: number; sending?: boolean };

type Timers = Pick<Homey.Homey, "setTimeout" | "clearTimeout">;

// Only the device screen can opt into deferred writes. This queue never opens
// a connection. The owner calls flush after authenticating the current link.
export class DeferredControls {
  private readonly deferred = new Map<Control["type"], ControlRequest>();
  private readonly latest = new Map<Control["type"], ControlRequest>();
  private expiryTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly timers: Timers,
    private readonly available: () => boolean,
    private readonly change: () => void,
    private readonly logFailure: (failure: MonitorError) => void,
  ) {}

  get pending(): boolean {
    return this.deferred.size > 0;
  }

  get pendingMode() {
    const control = this.deferred.get("mode")?.control;
    return control?.type === "mode" ? control.mode : undefined;
  }

  get pendingTarget(): number | undefined {
    const control = this.deferred.get("target")?.control;
    return control?.type === "target" ? control.temperature : undefined;
  }

  private planExpiry(): void {
    if (this.expiryTimer) this.timers.clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    let next = Infinity;
    for (const request of this.deferred.values())
      if (!request.sending) next = Math.min(next, request.expires);
    if (Number.isFinite(next))
      this.expiryTimer = this.timers.setTimeout(
        () => {
          this.expiryTimer = undefined;
          this.expireControls();
          this.planExpiry();
        },
        Math.max(1, Math.ceil(next - performance.now())),
      );
  }

  cancel(): void {
    this.latest.clear();
    if (!this.deferred.size) return;
    this.deferred.clear();
    this.planExpiry();
    this.change();
  }

  private expireControls(): void {
    for (const [type, request] of this.deferred) {
      if (request.sending || performance.now() < request.expires) continue;
      this.deferred.delete(type);
      this.logFailure(new MonitorError("timeout", `deferred_${type}`));
      this.change();
    }
  }

  async submit(control: Control, send: () => Promise<void>): Promise<void> {
    this.expireControls();
    const alreadyPending = this.deferred.size > 0;
    const { type } = control;
    if (type === "target" && this.pendingMode && this.pendingMode !== "manual")
      throw new MonitorError("manual_mode_required");
    const request = {
      control,
      expires: performance.now() + OFFLINE_CONTROL_MS,
    };
    this.latest.set(type, request);
    if (control.type === "mode" && control.mode !== "manual") {
      this.latest.delete("target");
      this.deferred.delete("target");
    }
    if (this.available() && !alreadyPending) {
      try {
        await send();
        return;
      } catch (error) {
        const failure = asMonitorError(error);
        if (
          this.latest.get(type) !== request ||
          this.available() ||
          failure.detail === `${type}_readback` ||
          ![
            // A control can time out waiting for a poll that lost its connection
            // and is still tearing down the peripheral.
            "busy",
            "disconnected",
            "transport",
            "timeout",
            "write_unconfirmed",
          ].includes(failure.code)
        )
          throw failure;
      }
    }
    // The existing reconnect loop owns the radio. Never start a second connection here.
    this.deferred.set(type, request);
    this.planExpiry();
    this.change();
  }

  async flush(
    send: (control: Control, beforeWrite: () => void) => Promise<void>,
  ): Promise<void> {
    this.expireControls();
    for (const type of ["mode", "target"] as const) {
      if (type === "target" && this.deferred.has("mode")) return;
      const request = this.deferred.get(type);
      if (!request) continue;
      const { control } = request;
      const beforeWrite = () => {
        this.expireControls();
        if (!this.available()) throw new MonitorError("disconnected");
        if (
          this.deferred.get(type) !== request ||
          (type === "target" && this.deferred.has("mode"))
        )
          throw new MonitorError("busy", "deferred_replaced");
        request.sending = true;
      };
      try {
        await send(control, beforeWrite);
      } catch (error) {
        const failure = asMonitorError(error);
        if (failure.detail === "deferred_replaced") return;
        // A manual selection may arrive during the target's mode read.
        // Check the target against that new mode on the next pass.
        if (
          failure.code === "manual_mode_required" &&
          this.deferred.has("mode")
        )
          return;
        // Transport loss is retried by run() after reconnect. A definitive
        // rejection or conflicting readback must never be replayed.
        if (
          failure.code !== "manual_mode_required" &&
          failure.code !== "rejected" &&
          failure.detail !== `${type}_readback`
        )
          throw failure;
        if (type === "mode" && this.deferred.get(type) === request)
          this.deferred.delete("target");
        this.logFailure(failure);
      } finally {
        request.sending = false;
        if (this.deferred.get(type) === request && !this.expiryTimer)
          this.planExpiry();
      }
      if (this.deferred.get(type) === request) this.deferred.delete(type);
      this.planExpiry();
      this.change();
    }
  }
}
