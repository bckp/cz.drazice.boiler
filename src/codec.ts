import { randomBytes } from "node:crypto";
import { MonitorError } from "./errors";

export const Op = {
  firmware: 3,
  model: 2,
  mode: 4,
  errors: 5,
  heating: 6,
  lower: 7,
  upper: 8,
  target: 9,
  programHigh: 10,
  clock: 11,
  adjustClock: 13,
  setTarget: 14,
  programLow: 15,
  setMode: 18,
  hdo: 20,
  setHdo: 27,
  tariff: 33,
  setProgram: 42,
  confirm: 51,
  reject: 52,
  pin: 53,
  pinResult: 57,
  bonded: 58,
  holiday: 60,
  setHoliday: 61,
  cancelHoliday: 64,
  identify: 68,
  resetEnergy: 73,
  antiLegionella: 76,
  programTarget: 82,
  volume: 83,
  energy: 93,
  anode: 94,
} as const;

export const modes = [
  "stop",
  "manual",
  "hdo",
  "smart",
  "smart_hdo",
  "antifreeze",
  "program",
  "test",
  "holiday",
] as const;
export type Mode = (typeof modes)[number];
export const TARGET_MIN = 40;
export const TARGET_MAX = 80;
export const PROGRAM_MIN = 10;
export const HOLIDAY_MAX_DAYS = 365;

const selectableModes = ["manual", "smart", "antifreeze", "program"] as const;
type SelectableMode = (typeof selectableModes)[number];
type SettingArguments = {
  mode: { mode: SelectableMode };
  hdo: { enabled: boolean };
  program: { low: number; high: number };
  holiday: { startsIn: number; duration: number };
  cancelHoliday: Record<never, never>;
  antiLegionella: { enabled: boolean };
  resetEnergy: Record<never, never>;
};
export type SettingName = keyof SettingArguments;
export type HeaterSetting = {
  [K in SettingName]: { type: K } & SettingArguments[K];
}[SettingName];

function wholeNumber(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

export function heaterSetting(
  type: SettingName,
  { mode, enabled, low, high, startsIn, duration }: Record<string, unknown>,
): HeaterSetting {
  switch (type) {
    case "mode": {
      const selected = selectableModes.find((value) => value === mode);
      if (!selected) throw new MonitorError("invalid_mode");
      return { type, mode: selected };
    }
    case "hdo":
    case "antiLegionella":
      if (typeof enabled !== "boolean")
        throw new MonitorError("invalid_setting");
      return { type, enabled };
    case "program":
      if (
        !wholeNumber(low, PROGRAM_MIN, TARGET_MAX) ||
        !wholeNumber(high, PROGRAM_MIN, TARGET_MAX) ||
        low >= high
      )
        throw new MonitorError("program_range");
      return { type, low, high };
    case "holiday":
      if (
        !wholeNumber(startsIn, 0, HOLIDAY_MAX_DAYS) ||
        !wholeNumber(duration, 1, HOLIDAY_MAX_DAYS)
      )
        throw new MonitorError("holiday_range");
      return { type, startsIn, duration };
    case "cancelHoliday":
    case "resetEnergy":
      return { type };
  }
}

export function modeWithHdo(mode: SelectableMode, enabled: boolean): Mode {
  if (enabled && mode === "manual") return "hdo";
  if (enabled && mode === "smart") return "smart_hdo";
  return mode;
}

export function operatingModeSelection(
  mode: Values["mode"] | undefined,
): SelectableMode | null | undefined {
  if (mode === undefined) return undefined;
  if (mode === "hdo") return "manual";
  if (mode === "smart_hdo") return "smart";
  return selectableModes.find((choice) => choice === mode) ?? null;
}

export function manualMode(mode: Values["mode"] | undefined): boolean {
  return mode === "manual" || mode === "hdo";
}

export const statusFields = ["errors", "mode", "target", "heating"] as const;
export const probes = ["upper", "lower"] as const;
export const core = [...statusFields, ...probes] as const;
export const optional = [
  "firmware",
  "model",
  "volume",
  "hdo",
  "tariff",
  "programLow",
  "programHigh",
  "programTarget",
  "holiday",
  "antiLegionella",
  "anode",
  "energy",
  "clock",
] as const;
export type Core = (typeof core)[number];
export type Optional = (typeof optional)[number];
export type Field = Core | Optional;
export type Firmware = { version: string; board: string; serial: string };
export type Values = {
  errors: number;
  mode: Mode | number;
  upper: number;
  lower: number;
  target: number;
  heating: boolean;
  hdo: boolean;
  tariff: boolean;
  antiLegionella: boolean;
  programHigh: number;
  programLow: number;
  programTarget: number;
  firmware: Firmware;
  model: string;
  volume: number;
  holiday: { startsIn: number; duration: number };
  anode: number;
  energy: number;
  clock: string;
};

export function clientId(): string {
  return randomBytes(3).toString("hex").toUpperCase();
}

function encode(op: number, uid = 0, body = Buffer.alloc(0)): Buffer {
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt16LE(op);
  frame.writeUInt16LE(uid, 2);
  body.copy(frame, 4);
  return frame;
}

export function identityRequest(id: string): Buffer {
  if (!/^[A-F0-9]{6}$/.test(id))
    throw new MonitorError("identity", "client_id");
  return encode(Op.identify, 0, Buffer.from(id, "ascii"));
}

export function pinRequest(pin: string, uid: number): Buffer {
  if (!/^\d{1,10}$/.test(pin) || Number(pin) > 0xffffffff) {
    throw new MonitorError("pin_invalid");
  }
  const body = Buffer.alloc(4);
  body.writeUInt32LE(Number(pin));
  return encode(Op.pin, requestUid(uid), body);
}

function requestUid(uid: number): number {
  if (!Number.isInteger(uid) || uid < 1 || uid > 255)
    throw new MonitorError("protocol", "request_uid");
  return uid;
}

export function readRequest(field: Field, uid = 0): Buffer {
  return encode(Op[field], field === "energy" ? requestUid(uid) : 0);
}

export function targetTemperature(value: unknown): number {
  if (!wholeNumber(value, TARGET_MIN, TARGET_MAX)) {
    throw new MonitorError("temperature_range");
  }
  return value;
}

export function setTargetRequest(temperature: number, uid: number): Buffer {
  return settingRequest(Op.setTarget, uid, targetTemperature(temperature));
}

export function settingRequest(
  op: number,
  uid: number,
  ...values: number[]
): Buffer {
  const body = Buffer.alloc(4 * values.length);
  values.forEach((value, index) => body.writeUInt32LE(value, index * 4));
  return encode(op, requestUid(uid), body);
}

export function antiLegionellaRequest(enabled: boolean, uid: number): Buffer {
  return encode(
    Op.antiLegionella,
    requestUid(uid),
    Buffer.from([1, Number(enabled)]),
  );
}

export function adjustClockRequest(seconds: number, uid: number): Buffer {
  if (!Number.isSafeInteger(seconds))
    throw new MonitorError("protocol", "clock_offset");
  const body = Buffer.alloc(8);
  body.writeBigInt64LE(BigInt(seconds));
  return encode(Op.adjustClock, requestUid(uid), body);
}

export type Reply = { op: number; frame: Buffer };

export function decode(frame: Buffer): Reply {
  const header = frame.toString("latin1", 0, 2);
  if (!/^\d{2}$/.test(header) || frame.length > 512) {
    throw new MonitorError("protocol", "frame_header");
  }
  return { op: Number(header), frame };
}

export function confirmationUid(reply: Reply): number {
  if (reply.frame.length < 4)
    throw new MonitorError("protocol", "confirmation_length");
  return reply.frame.readUInt16LE(2) & 0xff;
}

export function payload(reply: Reply): string {
  if (reply.frame.length < 5) throw new MonitorError("protocol", "text_length");
  const body = reply.frame.subarray(2, -2);
  const zero = body.indexOf(0);
  const text = new TextDecoder("utf-8", { fatal: true });
  try {
    return text.decode(zero < 0 ? body : body.subarray(0, zero));
  } catch {
    throw new MonitorError("protocol", "text_encoding");
  }
}

function numeric(
  text: string,
  min: number,
  max: number,
  integer = false,
): number {
  const pattern = integer ? /^-?\d+$/ : /^-?\d+(?:\.\d+)?$/;
  if (!pattern.test(text)) throw new MonitorError("protocol", "number_format");
  const value = Number(text);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new MonitorError("protocol", "number_range");
  }
  return value;
}

export function rejectionUid(reply: Reply): number {
  return numeric(payload(reply), 0, 0xffff, true) & 0xff;
}

function parseField(field: Field, reply: Reply): Values[Field] {
  if (field === "energy") {
    if (reply.op !== Op.confirm || reply.frame.length < 8) {
      throw new MonitorError("protocol", "energy_length");
    }
    return reply.frame.readUInt32LE(4) / 1000;
  }
  if (reply.op !== Op[field])
    throw new MonitorError("protocol", "unexpected_opcode");
  const text = payload(reply);
  switch (field) {
    case "upper":
    case "lower":
      // Preserve plausible overheating readings above the configurable setpoint range.
      return numeric(text, -40, 150);
    case "target":
    case "programLow":
    case "programHigh":
    case "programTarget":
      return numeric(text, 0, 100);
    case "heating":
    case "hdo":
      return numeric(text, 0, 1, true) === 1;
    case "tariff":
    case "antiLegionella":
      return numeric(text, 0, 0xffff, true) > 0;
    case "mode": {
      const code = numeric(text, 0, 255, true);
      return modes[code] ?? code;
    }
    case "errors":
      return numeric(text, 0, 0xffffffff, true);
    case "anode":
      return numeric(text, -100000, 100000) / 1000;
    case "volume":
      return numeric(text, 1, 10000);
    case "holiday":
      if (!/^\d{16}$/.test(text))
        throw new MonitorError("protocol", "holiday_format");
      return {
        startsIn: Number(text.slice(0, 8)),
        duration: Number(text.slice(8)),
      };
    case "clock":
      if (!/^[0-6]\.(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(text)) {
        throw new MonitorError("protocol", "clock_format");
      }
      return text;
    case "firmware": {
      const [version, board, serial, extra] = text.split(";");
      if (
        !version ||
        !/^\d+(?:\.\d+)+$/.test(version) ||
        !board ||
        !serial ||
        extra !== undefined
      ) {
        throw new MonitorError("protocol", "firmware_format");
      }
      return { version, board, serial };
    }
    case "model":
      if (
        !text ||
        [...text].some(
          (character) =>
            character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        )
      )
        throw new MonitorError("protocol", "label_format");
      return text;
  }
}

export function readValue<K extends Field>(field: K, reply: Reply): Values[K] {
  return parseField(field, reply) as Values[K];
}

export function supportsAntiLegionella(version: string): boolean {
  const [major, minor] = version.split(".").map(Number);
  return (major ?? 0) > 1 || (major === 1 && (minor ?? 0) >= 6);
}

export function errorCodes(mask: number): string[] {
  return Array.from({ length: 32 }, (_, bit) => bit)
    .filter((bit) => (mask & (1 << bit)) !== 0)
    .map((bit) =>
      bit < 9 ? `Er${String(bit + 1).padStart(2, "0")}` : `bit ${bit + 1}`,
    );
}
