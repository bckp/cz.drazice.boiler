import {
  core,
  heaterSetting,
  targetTemperature,
  type SettingName,
} from "./codec";
import { MonitorError, asMonitorError } from "./errors";
import {
  BoilerSession,
  type Gatt,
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
};
export type LinkEvent = "link_lost" | "link_restored";
type Report = (error: MonitorError) => void;
type PairTrace = (
  stage:
    | "ble_connect"
    | "gatt_ready"
    | "waiting_for_pin"
    | "pin_submitted"
    | "authenticated"
    | "read"
    | "telemetry",
  detail?: string,
) => void;

const LEGAL: Record<LinkState, readonly LinkState[]> = {
  disconnected: ["connecting", "reconnecting", "paused"],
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
  private flight?: Promise<void>;
  private writing = false;
  private queuedWrites = 0;
  private lastWrite?: Promise<void>;
  private clockSyncBlocked = false;
  private clockDue = 0;
  private clockZone?: string;
  private closing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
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
  ) {
    this.telemetry = new Telemetry(options.staleMs);
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    if (this.options.paused) this.transition("paused");
    else this.plan(0);
  }

  private transition(next: LinkState): void {
    if (this.state === next) return;
    if (!LEGAL[this.state].includes(next))
      throw new MonitorError("protocol", "transition");
    this.linkState = next;
    this.change();
  }

  private plan(ms: number): void {
    clearTimeout(this.timer);
    if (
      this.stopped ||
      this.options.paused ||
      this.repairing ||
      this.state === "authentication_failed"
    )
      return;
    this.timer = setTimeout(() => {
      void this.refresh().catch(() => {});
    }, ms);
  }

  private logFailure(error: MonitorError): void {
    this.diagnostics.failures++;
    this.diagnostics.lastError = [error.code, error.detail]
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
    if (!session) return Promise.resolve();
    this.closing = session
      .close()
      .catch((error) => this.logFailure(asMonitorError(error)))
      .finally(() => {
        this.closing = undefined;
      });
    return this.closing;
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
        const link = await session.open(() => {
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
        });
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
        this.transition("authenticating");
        await session.authenticate(this.id);
        if (this.state !== "authenticating")
          throw new MonitorError("disconnected");
        this.clockDue = 0;
        this.transition("connected");
      }
      const session = this.session;
      const collection = await session.collectCore();
      if (
        this.stopped ||
        this.options.paused ||
        this.repairing ||
        this.state === "disconnected"
      ) {
        throw new MonitorError("disconnected");
      }
      if (collection.statusTimeout)
        throw new MonitorError("protocol", collection.statusTimeout.detail);
      this.telemetry.accept(collection);
      for (const error of collection.errors) this.logFailure(error);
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
      const supplemental = await session.collectOptional(optionalPeriod, 2_500);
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
    if (this.flight) {
      if (this.writing)
        return this.flight.catch(() => {}).then(() => this.refresh());
      return this.flight;
    }
    if (this.closing) return Promise.reject(new MonitorError("busy"));
    const remaining = this.notBefore - performance.now();
    if (remaining > 1) {
      this.plan(Math.ceil(remaining));
      return Promise.reject(new MonitorError("backoff"));
    }
    return this.track(() => this.run());
  }

  private track(run: () => Promise<void>, writing = false): Promise<void> {
    clearTimeout(this.timer);
    this.writing = writing;
    this.flight = run().finally(() => {
      this.flight = undefined;
      this.writing = false;
      this.plan(
        this.failures
          ? Math.max(1, this.notBefore - performance.now())
          : this.options.pollMs,
      );
    });
    return this.flight;
  }

  private writableSession(): BoilerSession {
    if (this.stopped || this.options.paused || this.repairing)
      throw new MonitorError("paused");
    if (this.state === "authentication_failed")
      throw new MonitorError("pin_required");
    if (!this.session || !this.available)
      throw new MonitorError("disconnected");
    return this.session;
  }

  async setTargetTemperature(value: unknown): Promise<void> {
    const temperature = targetTemperature(value);
    await this.applySetting("target", async (session) => {
      const samples = await session.setTarget(temperature);
      return { samples, confirmed: samples.target.value === temperature };
    });
  }

  async setHeaterSetting(
    type: SettingName,
    args: Record<string, unknown>,
  ): Promise<void> {
    const setting = heaterSetting(type, args);
    await this.applySetting(type, (session) => session.applySetting(setting));
  }

  private async applySetting(
    operation: string,
    change: (session: BoilerSession) => Promise<SettingReadback>,
  ): Promise<void> {
    const session = this.writableSession();
    const previous = this.lastWrite;
    this.queuedWrites++;
    const write = (async () => {
      if (previous) await previous.catch(() => {});
      while (this.flight) await this.flight.catch(() => {});
      if (this.writableSession() !== session)
        throw new MonitorError("disconnected");
      await this.track(
        () => this.writeAndPublish(session, operation, change),
        true,
      );
    })();
    this.lastWrite = write;
    try {
      await write;
    } finally {
      if (this.lastWrite === write) this.lastWrite = undefined;
      this.queuedWrites--;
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
    if (this.writableSession() !== session)
      throw new MonitorError("disconnected");
    const { samples, invalid = [], confirmed } = result;
    this.telemetry.accept({ samples, errors: [], invalid });
    this.change();
    if (!confirmed)
      throw new MonitorError("write_unconfirmed", `${operation}_readback`);
  }

  async action(reconnect: boolean): Promise<void> {
    if (this.stopped || this.options.paused || this.repairing)
      throw new MonitorError("paused");
    if (this.state === "authentication_failed")
      throw new MonitorError("pin_required");
    if (!reconnect && this.flight) {
      await this.refresh();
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
      clearTimeout(this.timer);
      this.telemetry.invalidate();
      this.transition("disconnected");
      await this.detach();
    }
    await this.refresh();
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
      clearTimeout(this.timer);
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
  ): Promise<void> {
    if (this.repairing || this.stopped) throw new MonitorError("busy");
    this.repairing = true;
    this.repairAbort = new AbortController();
    clearTimeout(this.timer);
    this.telemetry.invalidate();
    this.change();
    try {
      await this.detach();
      await this.flight?.catch(() => {});
      const combined = signal
        ? AbortSignal.any([signal, this.repairAbort.signal])
        : this.repairAbort.signal;
      await verify(this.transport, id, pin, this.report, combined);
      if (combined.aborted || this.stopped)
        throw new MonitorError("disconnected");
      await save();
      this.id = id;
      this.notBefore = 0;
      this.failures = 0;
      this.transition(this.options.paused ? "paused" : "disconnected");
    } finally {
      this.repairing = false;
      this.repairAbort = undefined;
      this.plan(0);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.repairAbort?.abort();
    clearTimeout(this.timer);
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
): Promise<void> {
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
    await session.open(() => {});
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
    if (
      collection.statusTimeout ||
      !collection.samples.errors ||
      !collection.samples.mode
    ) {
      throw new MonitorError("protocol", "pair_telemetry");
    }
  } catch (error) {
    const failure = asMonitorError(error);
    report(failure);
    throw failure;
  } finally {
    signal?.removeEventListener("abort", cancel);
    await session.close().catch((error) => report(asMonitorError(error)));
  }
}
