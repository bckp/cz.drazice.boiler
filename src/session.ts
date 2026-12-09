import {
  Op,
  core,
  statusFields,
  probes,
  optional,
  identityRequest,
  pinRequest,
  readRequest,
  setTargetRequest,
  settingRequest,
  antiLegionellaRequest,
  adjustClockRequest,
  manualMode,
  modes,
  modeWithHdo,
  decode,
  confirmationUid,
  rejectionUid,
  payload,
  readValue,
  supportsAntiLegionella,
  type Field,
  type HeaterSetting,
  type Reply,
  type Values,
} from "./codec";
import { asMonitorError, deadline, MonitorError } from "./errors";
import { setTimeout as wait } from "node:timers/promises";
import { EventEmitter, once } from "node:events";
import { clockOffset } from "./clock";

export type Sample<K extends Field = Field> = { value: Values[K]; at: number };
export type Measurements = { [K in Field]?: Sample<K> };
export type SettingReadback = {
  samples: Measurements;
  confirmed: boolean;
  invalid?: Field[];
};
export type Collection = {
  samples: Measurements;
  invalid: Field[];
  errors: MonitorError[];
  statusTimeout?: MonitorError;
};
export type Gatt = { service: string; characteristics: string[] };
export type Link = {
  rssi?: { value: number; at: number };
  gatt: Gatt[];
  write(frame: Buffer): Promise<void>;
  close(): Promise<void>;
};
export type Transport = {
  open(
    onFrame: (frame: Buffer) => void,
    onLoss: () => void,
    signal: AbortSignal,
  ): Promise<Link>;
};

const COMMAND_GAP_MS = 110;
const AUTH_RESPONSE_MS = 2_000;
const CORE_RESPONSE_MS = 4_000;
const OPTIONAL_RESPONSE_MS = 1_200;
const OPTIONAL_RETRY_MS = 300_000;
const OPTIONAL_PERIOD_MS = 25_000;
const PIN_WINDOW_MS = 60_000;
const SETTING_RESPONSE_MS = 4_000;
const CLOCK_SAMPLE_MS = 10_000;
const CLOCK_TOLERANCE_S = 30;
type Received = Reply & { at: number };
type Pending = {
  match: (reply: Reply) => boolean;
  resolve: (reply: Received) => void;
  reject: (error: MonitorError) => void;
};

export class BoilerSession {
  private link?: Link;
  private pending?: Pending;
  private uid = 0;
  private nextWrite = 0;
  private closed = false;
  private accepted = false;
  private readonly abort = new AbortController();
  private readonly due = new Map<Field, number>();
  private optionalIndex = 0;
  private clock?: Sample<"clock"> | null;
  private publishedClock?: Sample<"clock"> | null;
  private readonly clockUpdates = new EventEmitter<{ clock: [] }>();
  private firmware?: Values["firmware"];

  constructor(
    private readonly transport: Transport,
    private readonly report: (error: MonitorError) => void,
    private readonly traceRead?: (detail: string) => void,
  ) {}

  async open(onLoss: () => void): Promise<Link> {
    const link = await this.transport.open(
      (frame) => this.receive(frame),
      () => {
        this.pending?.reject(new MonitorError("disconnected"));
        this.abort.abort();
        onLoss();
      },
      this.abort.signal,
    );
    this.link = link;
    if (this.closed) {
      await link.close();
      throw new MonitorError("disconnected");
    }
    return link;
  }

  private receive(frame: Buffer): void {
    if (this.closed) return;
    try {
      const reply = { ...decode(frame), at: Date.now() };
      if (this.accepted && reply.op === Op.clock) {
        try {
          this.clock = { value: readValue("clock", reply), at: reply.at };
          this.clockUpdates.emit("clock");
        } catch (error) {
          this.clock = null;
          this.report(asMonitorError(error));
        }
      }
      if (this.pending?.match(reply)) this.pending.resolve(reply);
    } catch (error) {
      const failure = asMonitorError(error);
      if (this.pending) this.pending.reject(failure);
      else this.report(failure);
    }
  }

  private async exchange(
    frame: Buffer,
    match: Pending["match"],
    ms: number,
    field?: Field,
  ): Promise<Received> {
    if (this.pending) throw new MonitorError("busy");
    if (!this.link || this.closed) throw new MonitorError("disconnected");
    const delay = this.nextWrite - performance.now();
    if (delay > 0) await wait(delay, undefined, { signal: this.abort.signal });
    if (this.closed || this.abort.signal.aborted)
      throw new MonitorError("disconnected");
    const response = new Promise<Received>((resolve, reject) => {
      this.pending = { match, resolve, reject };
    });
    // Notifications can arrive before the SDK write settles, including errors.
    void response.catch(() => {});
    const started = performance.now();
    this.nextWrite = started + COMMAND_GAP_MS;
    const trace = field ? this.traceRead : undefined;
    let writtenAt: number | undefined;
    let receivedAt: number | undefined;
    try {
      await this.link.write(frame);
      if (trace) writtenAt = performance.now();
      const received = await deadline(response, ms, "reply");
      if (trace) receivedAt = performance.now();
      return received;
    } finally {
      this.pending = undefined;
      if (trace) {
        const write =
          writtenAt === undefined
            ? "failed"
            : `${Math.round(writtenAt - started)}ms`;
        const reply =
          receivedAt === undefined || writtenAt === undefined
            ? "unconfirmed"
            : `${Math.round(receivedAt - writtenAt)}ms`;
        trace(`${field} write=${write} reply=${reply}`);
      }
    }
  }

  private nextUid(): number {
    this.uid = (this.uid % 255) + 1;
    return this.uid;
  }

  async authenticate(
    id: string,
    getPin?: () => Promise<string>,
  ): Promise<void> {
    const reply = await this.exchange(
      identityRequest(id),
      (message) => message.op === Op.bonded || message.op === Op.pin,
      AUTH_RESPONSE_MS,
    );
    if (reply.op === Op.pin) {
      if (!getPin) throw new MonitorError("pin_required");
      let pin: string;
      try {
        pin = await this.waitForPin(getPin);
      } catch (error) {
        if (asMonitorError(error).code === "timeout")
          throw new MonitorError("pin_required", "pin_expired");
        throw error;
      }
      const uid = this.nextUid();
      const result = await this.exchange(
        pinRequest(pin, uid),
        (message) =>
          message.op === Op.pinResult ||
          (message.op === Op.reject && rejectionUid(message) === uid),
        AUTH_RESPONSE_MS,
      );
      if (result.op === Op.reject) throw new MonitorError("pin_invalid");
      const outcome = payload(result);
      if (!/^\d+$/.test(outcome))
        throw new MonitorError("protocol", "pin_result");
      if (Number(outcome) !== 1) throw new MonitorError("pin_invalid");
    }
    this.accepted = true;
  }

  private async waitForPin(getPin: () => Promise<string>): Promise<string> {
    let cancel: () => void = () => {};
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => reject(new MonitorError("disconnected"));
      this.abort.signal.addEventListener("abort", cancel, { once: true });
      if (this.abort.signal.aborted) cancel();
    });
    try {
      return await deadline(
        Promise.race([getPin(), interrupted]),
        PIN_WINDOW_MS,
        "pin",
      );
    } finally {
      this.abort.signal.removeEventListener("abort", cancel);
    }
  }

  private async read<K extends Field>(field: K): Promise<Sample<K>> {
    const uid = field === "energy" ? this.nextUid() : 0;
    const reply = await this.exchange(
      readRequest(field, uid),
      (message) => {
        if (message.op === Op.reject) return rejectionUid(message) === uid;
        return field === "energy"
          ? message.op === Op.confirm && confirmationUid(message) === uid
          : message.op === Op[field];
      },
      core.some((key) => key === field)
        ? CORE_RESPONSE_MS
        : OPTIONAL_RESPONSE_MS,
      field,
    );
    if (reply.op === Op.reject) throw new MonitorError("rejected", field);
    return { value: readValue(field, reply), at: reply.at };
  }

  private async writeSetting(
    request: (uid: number) => Buffer,
    operation: string,
  ): Promise<Received> {
    const uid = this.nextUid();
    try {
      const reply = await this.exchange(
        request(uid),
        (message) =>
          (message.op === Op.confirm && confirmationUid(message) === uid) ||
          (message.op === Op.reject && rejectionUid(message) === uid),
        SETTING_RESPONSE_MS,
      );
      if (reply.op === Op.reject) throw new MonitorError("rejected", operation);
      return reply;
    } catch (error) {
      const failure = asMonitorError(error);
      if (failure.code === "timeout" && failure.detail === "reply")
        throw new MonitorError("write_unconfirmed", operation);
      throw failure;
    }
  }

  async setTarget(temperature: number): Promise<{
    mode: Sample<"mode">;
    target: Sample<"target">;
  }> {
    if (!this.accepted) throw new MonitorError("pin_required");
    const mode = await this.read("mode");
    if (!manualMode(mode.value)) throw new MonitorError("manual_mode_required");
    const current = await this.read("target");
    if (current.value === temperature) return { mode, target: current };
    await this.writeSetting(
      (uid) => setTargetRequest(temperature, uid),
      "set_target",
    );
    return { mode, target: await this.read("target") };
  }

  async applySetting(setting: HeaterSetting): Promise<SettingReadback> {
    if (!this.accepted) throw new MonitorError("pin_required");
    const write = (op: number, ...values: number[]) =>
      this.writeSetting(
        (uid) => settingRequest(op, uid, ...values),
        setting.type,
      );

    switch (setting.type) {
      case "mode": {
        const hdo =
          setting.mode === "manual" || setting.mode === "smart"
            ? await this.read("hdo")
            : undefined;
        const expected = modeWithHdo(setting.mode, hdo?.value ?? false);
        await write(Op.setMode, modes.indexOf(expected));
        const mode = await this.read("mode");
        return { samples: { mode, hdo }, confirmed: mode.value === expected };
      }
      case "hdo": {
        await write(Op.setHdo, Number(setting.enabled));
        const hdo = await this.read("hdo");
        const mode = await this.read("mode");
        return {
          samples: { hdo, mode },
          confirmed: hdo.value === setting.enabled,
        };
      }
      case "program": {
        await write(Op.setProgram, setting.low, setting.high);
        const programLow = await this.read("programLow");
        const programHigh = await this.read("programHigh");
        this.due.delete("programTarget");
        return {
          samples: { programLow, programHigh },
          invalid: ["programTarget"],
          confirmed:
            programLow.value === setting.low &&
            programHigh.value === setting.high,
        };
      }
      case "holiday":
      case "cancelHoliday": {
        if (setting.type === "holiday")
          await write(Op.setHoliday, setting.startsIn, setting.duration);
        else await write(Op.cancelHoliday);
        const holiday = await this.read("holiday");
        const mode = await this.read("mode");
        const { startsIn, duration } = holiday.value;
        return {
          samples: { holiday, mode },
          confirmed:
            setting.type === "holiday"
              ? startsIn === setting.startsIn && duration === setting.duration
              : duration === 0,
        };
      }
      case "antiLegionella": {
        const firmware = this.firmware ?? (await this.read("firmware")).value;
        if (!supportsAntiLegionella(firmware.version))
          throw new MonitorError("firmware_unsupported");
        this.firmware = firmware;
        await this.writeSetting(
          (uid) => antiLegionellaRequest(setting.enabled, uid),
          setting.type,
        );
        const antiLegionella = await this.read("antiLegionella");
        return {
          samples: { antiLegionella },
          confirmed: antiLegionella.value === setting.enabled,
        };
      }
      case "resetEnergy": {
        await write(Op.resetEnergy, Math.floor(Date.now() / 1000));
        const energy = await this.read("energy");
        return {
          samples: { energy },
          invalid: ["energy"],
          confirmed: energy.value === 0,
        };
      }
    }
  }

  async synchronizeClock(timeZone: string): Promise<boolean> {
    if (!this.accepted) throw new MonitorError("pin_required");
    const observed = this.clock;
    if (!observed) return false;
    const age = Date.now() - observed.at;
    if (age < 0 || age > CLOCK_SAMPLE_MS) return false;
    const offset = clockOffset(observed, timeZone);
    if (Math.abs(offset) <= CLOCK_TOLERANCE_S) return true;
    const ack = await this.writeSetting(
      (uid) => adjustClockRequest(offset, uid),
      "sync_clock",
    );

    const signal = AbortSignal.any([
      this.abort.signal,
      AbortSignal.timeout(CLOCK_SAMPLE_MS),
    ]);
    while (!this.clock || this.clock === observed || this.clock.at < ack.at) {
      try {
        await once(this.clockUpdates, "clock", { signal });
      } catch {
        if (this.abort.signal.aborted) throw new MonitorError("disconnected");
        throw new MonitorError("write_unconfirmed", "clock_readback");
      }
    }
    if (Math.abs(clockOffset(this.clock, timeZone)) > CLOCK_TOLERANCE_S)
      throw new MonitorError("write_unconfirmed", "clock_readback");
    return true;
  }

  private async capture<K extends Field>(
    collection: Collection,
    field: K,
    period?: number,
  ): Promise<void> {
    try {
      const reading = await this.read(field);
      collection.samples[field] = reading as NonNullable<Measurements[K]>;
      if (period !== undefined) this.due.set(field, reading.at + period);
    } catch (error) {
      const failure = asMonitorError(error);
      if (
        failure.code === "disconnected" ||
        failure.code === "transport" ||
        (failure.code === "timeout" && failure.detail !== "reply")
      )
        throw failure;
      collection.errors.push(
        new MonitorError(
          failure.code,
          `${field}:${failure.detail ?? failure.code}`,
        ),
      );
      collection.invalid.push(field);
      if (period !== undefined)
        this.due.set(field, Date.now() + OPTIONAL_RETRY_MS);
    }
  }

  async collectCore(includeProbes = true): Promise<Collection> {
    if (!this.accepted) throw new MonitorError("pin_required");
    const collection: Collection = { samples: {}, invalid: [], errors: [] };

    for (const field of statusFields) {
      await this.capture(collection, field);
      const error = collection.errors.at(-1);
      if (error?.code === "timeout") {
        collection.statusTimeout = error;
        return collection;
      }
    }
    if (!includeProbes) return collection;

    // Fault bits can invalidate an otherwise plausible temperature.
    const mask = collection.samples.errors?.value;
    for (const field of probes) {
      const sensorFault = field === "upper" ? 0x12 : 0x14;
      if (
        mask === undefined ||
        (mask & sensorFault) !== 0 ||
        Date.now() < (this.due.get(field) ?? 0)
      ) {
        collection.invalid.push(field);
        continue;
      }
      const previousErrors = collection.errors.length;
      await this.capture(collection, field);
      if (collection.errors[previousErrors]?.code === "timeout")
        this.due.set(field, Date.now() + OPTIONAL_RETRY_MS);
    }
    return collection;
  }

  async collectOptional(
    period = OPTIONAL_PERIOD_MS,
    budget = Infinity,
  ): Promise<Collection> {
    if (!this.accepted) throw new MonitorError("pin_required");
    const collection: Collection = { samples: {}, invalid: [], errors: [] };
    const stopAt = performance.now() + budget;
    for (let scanned = 0; scanned < optional.length; scanned++) {
      if (performance.now() >= stopAt) break;
      const field = optional[this.optionalIndex]!;
      this.optionalIndex = (this.optionalIndex + 1) % optional.length;
      if (field === "clock" || Date.now() < (this.due.get(field) ?? 0))
        continue;
      if (
        field === "antiLegionella" &&
        (!this.firmware || !supportsAntiLegionella(this.firmware.version))
      )
        continue;
      const interval =
        field === "firmware" || field === "model" ? Infinity : period;
      await this.capture(collection, field, interval);
      if (field === "firmware") {
        this.firmware = collection.samples.firmware?.value;
        if (!this.firmware || !supportsAntiLegionella(this.firmware.version))
          collection.invalid.push("antiLegionella");
      }
    }
    if (this.clock !== this.publishedClock) {
      this.publishedClock = this.clock;
      if (this.clock) collection.samples.clock = this.clock;
      else collection.invalid.push("clock");
    }
    return collection;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.abort.abort();
    this.pending?.reject(new MonitorError("disconnected"));
    await this.link?.close();
  }
}
