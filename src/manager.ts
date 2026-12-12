import type Homey from "homey";
import {
  core,
  heaterSetting,
  manualMode,
  targetTemperature,
  type HeaterSetting,
  type SettingName,
} from "./codec";
import { MonitorError, asMonitorError, deadline } from "./errors";
import {
  BoilerSession,
  type Collection,
  type Gatt,
  type Measurements,
  type SettingReadback,
  type Transport,
} from "./session";
import { Telemetry, backoff } from "./telemetry";

export type LinkState =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "connected"
  | "reconnecting"
  | "authentication_failed"
  | "protocol_error"
  | "paused";
export type Options = {
  pollMs: number;
  staleMs: number;
  paused: boolean;
  clockTimeZone?: () => string;
  clockIntervalMs?: number;
};
export type Signal = { value: number; at: number };
export type Diagnostics = {
  failures: number;
  losses: number;
  reconnects: number;
  latencyMs?: number;
  lastError?: string;
  gatt: Gatt[];
  rssi?: Signal;
  rssiError?: string;
};
export type LinkEvent = "link_lost" | "link_restored";
type WriteSource = "control" | "flow";
const CONTROL_QUEUE_MS = 3_000;
const OFFLINE_CONTROL_MS = 5 * 60_000;
type Control =
  | Extract<HeaterSetting, { type: "mode" }>
  | { type: "target"; temperature: number };
type ControlRequest = { control: Control; expires: number; sending?: boolean };
type Report = (error: MonitorError) => void;
export type PairTrace = (
  stage:
    | "ble_connect"
    | "gatt_ready"
    | "waiting_for_pin"
    | "pin_submitted"
    | "authenticated"
    | "connection_reused"
    | "read"
    | "telemetry",
  detail?: string,
) => void;
export type VerifiedConnection = {
  session: BoilerSession;
  readings: Collection;
};
type Timers = Pick<Homey.Homey, "setTimeout" | "clearTimeout">;

const LEGAL: Record<LinkState, readonly LinkState[]> = {
  disconnected: ["connecting", "reconnecting", "connected", "paused"],
  connecting: ["authenticating", "disconnected", "protocol_error", "paused"],
  authenticating: [
    "connected",
    "authentication_failed",
    "disconnected",
    "protocol_error",
    "paused",
  ],
  connected: [
    "disconnected",
    "authentication_failed",
    "protocol_error",
    "paused",
  ],
  reconnecting: ["authenticating", "disconnected", "protocol_error", "paused"],
  authentication_failed: ["disconnected", "paused"],
  protocol_error: ["reconnecting", "disconnected", "connected", "paused"],
  paused: ["disconnected"],
};

export class ConnectionManager {
  readonly telemetry: Telemetry;
  // Display only. A matching readback can precede link loss in the same SDK call.
  readonly lastControls: Pick<Measurements, "mode" | "target"> = {};
  readonly diagnostics: Diagnostics = {
    failures: 0,
    losses: 0,
    reconnects: 0,
    gatt: [],
  };
  private linkState: LinkState = "disconnected";
  get state(): LinkState {
    return this.linkState;
  }

  private session?: BoilerSession;
  private readVerified = false;
  private flight?: Promise<void>;
  private queuedWrites = 0;
  private lastWrite?: Promise<void>;
  private readonly deferred = new Map<Control["type"], ControlRequest>();
  private readonly latest = new Map<Control["type"], ControlRequest>();
  private resumePoll = false;
  private readonly refreshWaiters = new Set<() => void>();
  private clockSyncBlocked = false;
  private clockDue = 0;
  private clockZone?: string;
  private closing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private notBefore = 0;
  private stopped = false;
  private repairing = false;
  private repairAbort?: AbortController;
  private established = false;
  private offlineEvent = false;
  private lastAction = -Infinity;

  constructor(
    private readonly transport: Transport,
    private id: string | undefined,
    private options: Options,
    private readonly change: (event?: LinkEvent) => void,
    private readonly report: Report,
    private readonly random = Math.random,
    private readonly timers: Timers = globalThis,
  ) {
    this.telemetry = new Telemetry(options.staleMs);
  }

  start(verified?: VerifiedConnection): boolean {
    const started = !this.started && !this.stopped;
    const adopted = !!(started && verified && this.id && this.adopt(verified));
    if (!adopted && verified) {
      void verified.session
        .close()
        .catch((error: unknown) => this.report(asMonitorError(error)));
    }
    if (!started) return false;
    this.started = true;
    if (this.options.paused) this.transition("paused");
    else this.plan(0);
    return adopted;
  }

  private adopt({ session, readings }: VerifiedConnection): boolean {
    if (this.options.paused) return false;
    const link = session.adopt(
      (error) => this.logFailure(error),
      () => this.disconnected(session),
    );
    if (!link) return false;
    this.session = session;
    this.readVerified = true;
    this.diagnostics.gatt = link.gatt;
    this.diagnostics.rssi = link.rssi;
    this.diagnostics.rssiError = undefined;
    this.clockDue = 0;
    this.established = true;
    this.telemetry.accept(readings);
    this.rememberControls(readings.samples);
    this.transition("connected");
    return true;
  }

  private transition(next: LinkState): void {
    if (this.state === next) return;
    if (!LEGAL[this.state].includes(next))
      throw new MonitorError("protocol", "transition");
    this.linkState = next;
    this.change();
  }

  private plan(ms: number): void {
    if (this.timer) this.timers.clearTimeout(this.timer);
    if (
      this.stopped ||
      this.options.paused ||
      this.repairing ||
      this.state === "authentication_failed"
    )
      return;
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      void this.refresh().catch(() => {});
    }, ms);
  }

  private logFailure(error: MonitorError): void {
    this.diagnostics.failures++;
    this.diagnostics.lastError = [error.code, error.detail, error.sdkCode]
      .filter(Boolean)
      .join(":");
    this.report(error);
  }

  private loseLink(): void {
    this.telemetry.invalidate();
    if (this.established && !this.offlineEvent) {
      this.offlineEvent = true;
      this.diagnostics.losses++;
      this.change("link_lost");
    } else {
      this.change();
    }
  }

  get available(): boolean {
    return (
      (this.state === "connected" ||
        (this.state === "protocol_error" && !!this.session)) &&
      !this.repairing &&
      !this.stopped
    );
  }

  private detach(): Promise<void> {
    if (this.closing) return this.closing;
    const session = this.session;
    this.session = undefined;
    this.readVerified = false;
    if (!session) return Promise.resolve();
    this.closing = session
      .close()
      .catch((error) => this.logFailure(asMonitorError(error)))
      .finally(() => {
        this.closing = undefined;
      });
    return this.closing;
  }

  private disconnected(session: BoilerSession): void {
    if (
      this.session !== session ||
      this.stopped ||
      this.repairing ||
      this.options.paused
    )
      return;
    this.transition("disconnected");
    this.loseLink();
    if (!this.flight) {
      const delay = this.retryDelay();
      void this.detach().then(() => this.plan(delay));
    }
  }

  private async run(): Promise<void> {
    const started = performance.now();
    try {
      if (!this.id) {
        this.transition("connecting");
        this.transition("authenticating");
        throw new MonitorError("pin_required");
      }
      if (!this.session) {
        this.transition(
          this.failures || this.established ? "reconnecting" : "connecting",
        );
        const session = new BoilerSession(this.transport, (error) =>
          this.logFailure(error),
        );
        this.session = session;
        const link = await session.open(() => this.disconnected(session));
        if (
          this.state === "disconnected" ||
          this.stopped ||
          this.options.paused ||
          this.repairing
        ) {
          throw new MonitorError("disconnected");
        }
        this.diagnostics.gatt = link.gatt;
        this.diagnostics.rssi = link.rssi;
        this.diagnostics.rssiError = undefined;
        this.transition("authenticating");
        await session.authenticate(this.id);
        if (this.state !== "authenticating")
          throw new MonitorError("disconnected");
        this.clockDue = 0;
        this.transition("connected");
      }
      const session = this.session;
      // Replacements arriving during replay belong to this same refresh. Each
      // pass consumes its requests or throws, leaving only newer choices.
      while (this.deferred.size) {
        await this.flushControls(session);
        if (this.writableSession() !== session)
          throw new MonitorError("disconnected");
      }
      const known = this.readVerified ? this.telemetry.valid() : undefined;
      this.readVerified = false;
      const yieldToWrite = () => this.queuedWrites > 0;
      const collection = await session.collectCore(true, known, yieldToWrite);
      if (
        this.stopped ||
        this.options.paused ||
        this.repairing ||
        this.state === "disconnected"
      ) {
        throw new MonitorError("disconnected");
      }
      if (!yieldToWrite() && !core.some((field) => collection.samples[field]))
        throw new MonitorError(
          "protocol",
          collection.errors[0]?.detail ?? "empty_telemetry",
        );
      this.telemetry.accept(collection);
      this.rememberControls(collection.samples);
      for (const error of collection.errors) this.logFailure(error);
      if (yieldToWrite()) {
        // Keep partial readings and fault invalidations without counting
        // an interrupted poll as a successful reconnect.
        this.resumePoll = true;
        this.change();
        return;
      }
      this.transition(
        collection.errors.length ? "protocol_error" : "connected",
      );
      this.diagnostics.latencyMs = Math.round(performance.now() - started);
      this.failures = 0;
      this.notBefore = 0;
      this.established = true;
      if (this.offlineEvent) {
        this.offlineEvent = false;
        this.diagnostics.reconnects++;
        this.change("link_restored");
      } else this.change();

      let rssiError: string | undefined;
      const signal = await session.readRssi()?.catch((error: unknown) => {
        const failure = asMonitorError(error);
        rssiError = [failure.code, failure.detail ?? "rssi", failure.sdkCode]
          .filter(Boolean)
          .join(":");
        this.report(failure);
        return undefined;
      });
      if (this.session !== session) return;
      if (!this.available) throw new MonitorError("disconnected");
      if (signal || rssiError !== this.diagnostics.rssiError) {
        this.diagnostics.rssiError = rssiError;
        if (signal) this.diagnostics.rssi = signal;
        this.change();
      }
      if (this.queuedWrites) return;
      await this.synchronizeClock(session);
      if (this.session !== session) return;
      if (!this.available) throw new MonitorError("disconnected");
      if (this.queuedWrites) return;

      // Publish core readings before probing optional fields which can time out.
      const optionalPeriod = Math.min(
        25_000,
        this.options.staleMs - this.options.pollMs,
      );
      const supplemental = await session.collectOptional(
        optionalPeriod,
        2_500,
        yieldToWrite,
      );
      if (this.session === session && !this.available)
        throw new MonitorError("disconnected");
      if (
        !this.stopped &&
        !this.options.paused &&
        !this.repairing &&
        this.available &&
        (Object.keys(supplemental.samples).length > 0 ||
          supplemental.invalid.length > 0 ||
          supplemental.errors.length > 0)
      ) {
        this.telemetry.accept(supplemental);
        for (const error of supplemental.errors) this.logFailure(error);
        this.change();
      }
    } catch (error) {
      await this.failLink(asMonitorError(error));
    }
  }

  private async synchronizeClock(session: BoilerSession): Promise<void> {
    const { clockTimeZone, clockIntervalMs } = this.options;
    if (!clockTimeZone || !clockIntervalMs || this.clockSyncBlocked) return;
    const zone = clockTimeZone();
    if (zone === this.clockZone && performance.now() < this.clockDue) return;
    try {
      if (
        (await session.synchronizeClock(zone)) &&
        this.options.clockTimeZone === clockTimeZone &&
        this.options.clockIntervalMs === clockIntervalMs
      ) {
        this.clockZone = zone;
        this.clockDue = performance.now() + clockIntervalMs;
      }
    } catch (error) {
      this.clockSyncBlocked = true;
      const failure = asMonitorError(error);
      if (failure.code !== "write_unconfirmed" && failure.code !== "rejected")
        throw failure;
      this.logFailure(failure);
    }
  }

  private async failLink(failure: MonitorError): Promise<never> {
    if (!this.stopped && !this.options.paused && !this.repairing) {
      if (failure.code === "pin_required" || failure.code === "pin_invalid") {
        this.cancelControls();
        this.transition("authentication_failed");
      } else if (failure.code === "protocol" || failure.code === "gatt") {
        this.transition("protocol_error");
      } else {
        this.transition("disconnected");
      }
      this.logFailure(failure);
      this.loseLink();
      this.retryDelay();
    }
    await this.detach();
    throw failure;
  }

  private retryDelay(): number {
    const delay = backoff(++this.failures, this.random);
    this.notBefore = performance.now() + delay;
    return delay;
  }

  refresh(): Promise<void> {
    if (this.stopped || this.options.paused || this.repairing)
      return Promise.reject(new MonitorError("paused"));
    if (this.state === "authentication_failed")
      return Promise.reject(new MonitorError("pin_required"));
    // A refresh waiting for the active write must not overtake the next one.
    if (this.queuedWrites)
      return new Promise<void>((resolve) =>
        this.refreshWaiters.add(resolve),
      ).then(() => this.refresh());
    if (this.flight) return this.flight;
    if (this.closing) return Promise.reject(new MonitorError("busy"));
    const remaining = this.notBefore - performance.now();
    if (remaining > 1) {
      this.plan(Math.ceil(remaining));
      return Promise.reject(new MonitorError("backoff"));
    }
    return this.track(() => this.run());
  }

  private track(run: () => Promise<void>): Promise<void> {
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.flight = run().finally(async () => {
      // Link loss can follow a definitive reply before the SDK write resolves.
      // In that case the command is complete, but this session still needs teardown.
      if (this.session && this.state === "disconnected") {
        this.retryDelay();
        await this.detach();
      }
      this.flight = undefined;
      this.plan(
        this.failures
          ? Math.max(1, this.notBefore - performance.now())
          : this.options.pollMs,
      );
    });
    return this.flight;
  }

  private checkControlAccess(): void {
    if (this.stopped || this.options.paused || this.repairing)
      throw new MonitorError("paused");
    if (!this.id || this.state === "authentication_failed")
      throw new MonitorError("pin_required");
  }

  private writableSession(): BoilerSession {
    this.checkControlAccess();
    if (!this.session || !this.available)
      throw new MonitorError("disconnected");
    return this.session;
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
    if (!this.stopped && Number.isFinite(next))
      this.expiryTimer = this.timers.setTimeout(
        () => {
          this.expiryTimer = undefined;
          this.expireControls();
          this.planExpiry();
        },
        Math.max(1, Math.ceil(next - performance.now())),
      );
  }

  private cancelControls(): void {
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

  private async submitControl(
    control: Control,
    send: () => Promise<void>,
  ): Promise<void> {
    this.checkControlAccess();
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
    if (this.available && !alreadyPending) {
      try {
        await send();
        return;
      } catch (error) {
        const failure = asMonitorError(error);
        if (
          this.latest.get(type) !== request ||
          this.available ||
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
        this.checkControlAccess();
      }
    }
    // The existing reconnect loop owns the radio. Never start a second connection here.
    this.deferred.set(type, request);
    this.planExpiry();
    this.change();
    if (!this.flight && !this.closing)
      this.plan(Math.max(0, Math.ceil(this.notBefore - performance.now())));
  }

  private async flushControls(session: BoilerSession): Promise<void> {
    this.expireControls();
    for (const type of ["mode", "target"] as const) {
      if (type === "target" && this.deferred.has("mode")) return;
      const request = this.deferred.get(type);
      if (!request) continue;
      const { control } = request;
      const beforeWrite = () => {
        this.expireControls();
        if (this.writableSession() !== session)
          throw new MonitorError("disconnected");
        if (
          this.deferred.get(type) !== request ||
          (type === "target" && this.deferred.has("mode"))
        )
          throw new MonitorError("busy", "deferred_replaced");
        request.sending = true;
      };
      try {
        if (this.writableSession() !== session)
          throw new MonitorError("disconnected");
        let result: SettingReadback;
        if (control.type === "mode") {
          result = await session.applySetting(control, beforeWrite);
        } else {
          const samples = await session.setTarget(
            control.temperature,
            undefined,
            beforeWrite,
          );
          result = {
            samples,
            confirmed: samples.target.value === control.temperature,
          };
        }
        this.acceptReadback(session, type, result);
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

  async setTargetTemperature(
    value: unknown,
    source: WriteSource = "flow",
  ): Promise<void> {
    const temperature = targetTemperature(value);
    const send = () =>
      this.applySetting(
        "target",
        async (session) => {
          const samples = await session.setTarget(
            temperature,
            source === "control"
              ? this.telemetry.reading("target")?.value
              : undefined,
          );
          return { samples, confirmed: samples.target.value === temperature };
        },
        source,
      );
    if (source === "control")
      return this.submitControl({ type: "target", temperature }, send);
    return send();
  }

  async setManualEnabled(enabled: unknown): Promise<void> {
    if (typeof enabled !== "boolean") throw new MonitorError("invalid_setting");
    let protectedMode = false;
    await this.applySetting(
      "mode",
      async (session) => {
        const result = await session.setManualEnabled(enabled);
        const mode = result.samples.mode?.value;
        protectedMode = !manualMode(mode) && mode !== "antifreeze";
        return result;
      },
      "control",
    );
    // Publish the observed mode but don't let Homey commit a switch value
    // that would override the heating indicator in automatic modes.
    if (protectedMode) throw new MonitorError("quick_action_mode");
  }

  async setHeaterSetting(
    type: SettingName,
    args: Record<string, unknown>,
    source: WriteSource = "flow",
  ): Promise<void> {
    const setting = heaterSetting(type, args);
    const send = () =>
      this.applySetting(
        type,
        (session) => session.applySetting(setting),
        source,
      );
    if (source === "control" && setting.type === "mode")
      return this.submitControl(setting, send);
    return send();
  }

  private async applySetting(
    operation: string,
    change: (session: BoilerSession) => Promise<SettingReadback>,
    source: WriteSource,
  ): Promise<void> {
    const session = this.writableSession();
    const expires = performance.now() + CONTROL_QUEUE_MS;
    const previous = this.lastWrite;
    this.queuedWrites++;
    // A caller can time out while waiting for a slot. Once a write starts,
    // let the session finish it and read the value back before releasing the slot.
    const waitFor = async (operation: Promise<void>) => {
      const pending = operation.catch(() => {});
      if (source === "flow") return pending;
      const remaining = expires - performance.now();
      if (remaining <= 0) throw new MonitorError("busy");
      await deadline(pending, remaining, "control_queue").catch(() => {
        throw new MonitorError("busy");
      });
    };
    const write = (async () => {
      if (previous) await waitFor(previous);
      while (this.flight) await waitFor(this.flight);
      if (source === "control" && performance.now() >= expires)
        throw new MonitorError("busy");
      if (this.writableSession() !== session)
        throw new MonitorError("disconnected");
      // Allow the current reconnect to finish before checking for a newer
      // buffered choice that has not had a turn yet.
      if (this.deferred.size) throw new MonitorError("busy");
      await this.track(() => this.writeAndPublish(session, operation, change));
    })();
    // Keep older writes in the chain if a later waiter times out first.
    const tail: Promise<void> = Promise.allSettled([previous, write]).then(
      () => {
        if (this.lastWrite === tail) this.lastWrite = undefined;
      },
    );
    this.lastWrite = tail;
    try {
      await write;
    } finally {
      this.queuedWrites--;
      if (!this.queuedWrites) {
        for (const resolve of this.refreshWaiters) resolve();
        this.refreshWaiters.clear();
        if (this.resumePoll && this.available && !this.flight) this.plan(0);
        this.resumePoll = false;
      }
    }
  }

  private async writeAndPublish(
    session: BoilerSession,
    operation: string,
    change: (session: BoilerSession) => Promise<SettingReadback>,
  ): Promise<void> {
    let result: SettingReadback;
    try {
      result = await change(session);
    } catch (error) {
      const failure = asMonitorError(error);
      if (
        failure.code === "manual_mode_required" ||
        failure.code === "rejected" ||
        failure.code === "firmware_unsupported"
      )
        throw failure;
      if (this.session !== session) throw failure;
      return this.failLink(failure);
    }
    try {
      this.acceptReadback(session, operation, result);
    } finally {
      this.change();
    }
  }

  private rememberControls({ mode, target }: Measurements): void {
    if (mode) this.lastControls.mode = mode;
    if (!manualMode(this.lastControls.mode?.value))
      delete this.lastControls.target;
    else {
      // The heater retains its manual setpoint through frost protection.
      // A mode-only reply can reuse a still-fresh target from this link.
      const current = target ?? this.telemetry.reading("target");
      if (current) this.lastControls.target = current;
    }
  }

  private acceptReadback(
    session: BoilerSession,
    operation: string,
    result: SettingReadback,
  ): void {
    const { samples, invalid = [], confirmed } = result;
    this.rememberControls(samples);
    if (this.session === session && this.available)
      this.telemetry.accept({ samples, errors: [], invalid });
    if (!confirmed)
      throw new MonitorError("write_unconfirmed", `${operation}_readback`);
  }

  private async refreshForAction(): Promise<void> {
    // A Flow joining a poll must wait for the full pass after a control
    // interrupts it. Waiting inside the poll itself would block the control.
    do {
      await this.refresh();
    } while (this.resumePoll);
  }

  async action(reconnect: boolean): Promise<void> {
    if (this.stopped || this.options.paused || this.repairing)
      throw new MonitorError("paused");
    if (this.state === "authentication_failed")
      throw new MonitorError("pin_required");
    if (!reconnect && this.flight) {
      await this.refreshForAction();
      return;
    }
    if (
      performance.now() < this.notBefore ||
      performance.now() - this.lastAction < 1_000
    ) {
      throw new MonitorError("backoff");
    }
    if (this.closing || (reconnect && this.flight))
      throw new MonitorError("busy");
    this.lastAction = performance.now();
    if (reconnect) {
      if (this.timer) this.timers.clearTimeout(this.timer);
      this.telemetry.invalidate();
      this.transition("disconnected");
      await this.detach();
    }
    await this.refreshForAction();
  }

  async configure(options: Options): Promise<void> {
    const wasPaused = this.options.paused;
    if (!!options.clockTimeZone !== !!this.options.clockTimeZone)
      this.clockSyncBlocked = false;
    if (
      options.clockIntervalMs !== this.options.clockIntervalMs ||
      options.clockTimeZone !== this.options.clockTimeZone
    )
      this.clockDue = 0;
    this.options = options;
    this.telemetry.staleMs = options.staleMs;
    if (options.paused && !wasPaused) {
      this.cancelControls();
      if (this.timer) this.timers.clearTimeout(this.timer);
      this.telemetry.invalidate();
      this.transition("paused");
      await this.detach();
    } else if (!options.paused && wasPaused) {
      await this.closing;
      await this.flight?.catch(() => {});
      if (this.options.paused || this.stopped) return;
      this.transition("disconnected");
      this.plan(0);
    } else if (!this.flight) {
      this.plan(Math.max(options.pollMs, this.notBefore - performance.now()));
    }
    this.change();
  }

  async repair(
    id: string,
    pin: () => Promise<string>,
    save: () => Promise<void>,
    signal?: AbortSignal,
    trace?: PairTrace,
  ): Promise<void> {
    if (this.repairing || this.stopped) throw new MonitorError("busy");
    this.repairing = true;
    this.cancelControls();
    this.repairAbort = new AbortController();
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.telemetry.invalidate();
    this.change();
    let verified: VerifiedConnection | undefined;
    const combined = signal
      ? AbortSignal.any([signal, this.repairAbort.signal])
      : this.repairAbort.signal;
    let releasing: Promise<void> | undefined;
    const release = () => {
      if (!verified || releasing) return;
      releasing = verified.session
        .close()
        .catch((error: unknown) => this.report(asMonitorError(error)));
      // stop() must be able to await teardown independently of the store RPC.
      this.closing = releasing.finally(() => {
        this.closing = undefined;
      });
    };
    try {
      await this.detach();
      await this.flight?.catch(() => {});
      verified = await verify(
        this.transport,
        id,
        pin,
        this.report,
        combined,
        trace,
      );
      if (combined.aborted || this.stopped)
        throw new MonitorError("disconnected");
      combined.addEventListener("abort", release, { once: true });
      await save();
      // The persisted ID is authoritative even if the repair view closed
      // while the store operation was in flight.
      this.id = id;
      this.notBefore = 0;
      this.failures = 0;
      this.transition(this.options.paused ? "paused" : "disconnected");
      if (combined.aborted || this.stopped)
        throw new MonitorError("disconnected");
      if (this.adopt(verified)) {
        verified = undefined;
        trace?.("connection_reused");
      }
    } finally {
      combined.removeEventListener("abort", release);
      release();
      if (releasing) await releasing;
      this.repairing = false;
      this.repairAbort = undefined;
      this.change();
      this.plan(0);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.cancelControls();
    this.repairAbort?.abort();
    if (this.timer) this.timers.clearTimeout(this.timer);
    await this.detach();
    await this.flight?.catch(() => {});
  }
}

export async function verify(
  transport: Transport,
  id: string,
  pin: () => Promise<string>,
  report: Report,
  signal?: AbortSignal,
  trace?: PairTrace,
): Promise<VerifiedConnection> {
  const session = new BoilerSession(
    transport,
    report,
    trace && ((detail) => trace("read", detail)),
  );
  const cancel = () => {
    void session.close().catch((error) => report(asMonitorError(error)));
  };
  if (signal?.aborted) throw new MonitorError("disconnected");
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    trace?.("ble_connect");
    await session.open(cancel);
    trace?.("gatt_ready");
    await session.authenticate(id, async () => {
      trace?.("waiting_for_pin");
      const enteredPin = await pin();
      trace?.("pin_submitted");
      return enteredPin;
    });
    trace?.("authenticated");
    const collection = await session.collectCore(false);
    trace?.(
      "telemetry",
      core.filter((field) => collection.samples[field]).join(",") || "none",
    );
    for (const error of collection.errors) report(error);
    // Pairing verifies the controller independently of its temperature probes.
    if (!collection.samples.errors || !collection.samples.mode) {
      throw new MonitorError("protocol", "pair_telemetry");
    }
    if (signal?.aborted) throw new MonitorError("disconnected");
    return { session, readings: collection };
  } catch (error) {
    const failure = asMonitorError(error);
    report(failure);
    await session
      .close()
      .catch((closeError: unknown) => report(asMonitorError(closeError)));
    throw failure;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
