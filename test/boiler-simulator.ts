import { Op } from "../src/codec";
import { MonitorError } from "../src/errors";
import type { Transport, Link } from "../src/session";

// Synthetic frames derived from the pinned reference parser. These are not captures.
export function textFrame(op: number, text = ""): Buffer {
  return Buffer.concat([
    Buffer.from(String(op).padStart(2, "0") + text),
    Buffer.alloc(2),
  ]);
}

export function energyFrame(uid: number, wattHours: number): Buffer {
  const frame = Buffer.alloc(8);
  frame.write("51");
  frame.writeUInt16LE(0x4000 | uid, 2);
  frame.writeUInt32LE(wattHours, 4);
  return frame;
}

function settingConfirmation(uid: number): Buffer {
  const frame = Buffer.alloc(4);
  frame.write("51");
  frame.writeUInt16LE(0x4000 | uid, 2);
  return frame;
}

export class BoilerSimulator implements Transport {
  readonly values = new Map<number, string>([
    [Op.firmware, "1.6;B;SYNTHETIC"],
    [Op.model, "OKHE 160 SMART"],
    [Op.errors, "0"],
    [Op.upper, "60.2"],
    [Op.lower, "32.5"],
    [Op.target, "65"],
    [Op.heating, "1"],
    [Op.mode, "3"],
    [Op.hdo, "1"],
    [Op.tariff, "0"],
    [Op.programLow, "38"],
    [Op.programHigh, "60"],
    [Op.programTarget, "38"],
    [Op.volume, "160"],
    [Op.holiday, "0000000200000007"],
    [Op.antiLegionella, "1"],
    [Op.anode, "350"],
  ]);
  readonly operations: number[] = [];
  readonly frames: Buffer[] = [];
  readonly bonds = new Set<string>();
  pin = 1234;
  wattHours = 123_456;
  openCount = 0;
  closeCount = 0;
  active = false;
  unavailable = false;
  writeCount = 0;
  maxWrites = 0;
  ignore = new Set<number>();
  reject = new Set<number>();
  ignoreChange = new Set<number>();
  malformed = new Map<number, Buffer>();
  dropOn?: number;
  targetReadback?: number;
  clockAfterAdjustment?: string;
  private onLoss?: () => void;
  private onFrame?: (frame: Buffer) => void;

  private setValue(op: number, value: string | number): void {
    this.values.set(op, String(value));
  }

  private applySetting(code: number, frame: Buffer): boolean {
    const apply = !this.ignoreChange.has(code);
    const value = () => frame.readUInt32LE(4);
    switch (code) {
      case Op.setMode:
        if (apply) this.setValue(Op.mode, value());
        return true;
      case Op.setHdo:
        if (apply) {
          const enabled = value();
          this.setValue(Op.hdo, enabled);
          const mode = Number(this.values.get(Op.mode));
          if (mode === 1 || mode === 2) this.setValue(Op.mode, 1 + enabled);
          if (mode === 3 || mode === 4) this.setValue(Op.mode, 3 + enabled);
        }
        return true;
      case Op.setProgram:
        if (apply) {
          this.setValue(Op.programLow, value());
          this.setValue(Op.programHigh, frame.readUInt32LE(8));
        }
        return true;
      case Op.setHoliday:
        if (apply) {
          const startsIn = String(value()).padStart(8, "0");
          const duration = String(frame.readUInt32LE(8)).padStart(8, "0");
          this.setValue(Op.holiday, startsIn + duration);
        }
        return true;
      case Op.cancelHoliday:
        if (apply) this.setValue(Op.holiday, "0000000000000000");
        return true;
      case Op.antiLegionella:
        if (frame.length === 4) return false;
        if (apply) this.setValue(Op.antiLegionella, frame.readUInt8(5));
        return true;
      case Op.resetEnergy:
        if (apply) this.wattHours = 0;
        return true;
      default:
        return false;
    }
  }

  disconnect(): void {
    if (!this.active) return;
    this.active = false;
    this.onLoss?.();
  }

  emit(frame: Buffer): void {
    if (this.active) this.onFrame?.(frame);
  }

  async open(
    onFrame: (frame: Buffer) => void,
    onLoss: () => void,
    signal: AbortSignal,
  ): Promise<Link> {
    this.openCount++;
    if (this.unavailable || signal.aborted) throw new MonitorError("not_found");
    if (this.active) throw new MonitorError("busy");
    this.active = true;
    this.onLoss = onLoss;
    this.onFrame = onFrame;
    let client = "";
    let verified = false;
    return {
      rssi: { value: -76, at: Date.now() },
      gatt: [{ service: "1899", characteristics: ["2b99"] }],
      write: async (frame) => {
        this.writeCount++;
        this.maxWrites = Math.max(this.maxWrites, this.writeCount);
        try {
          const code = frame.readUInt16LE(0);
          const uid = frame.readUInt16LE(2);
          this.operations.push(code);
          this.frames.push(Buffer.from(frame));
          if (this.dropOn === code) {
            this.dropOn = undefined;
            this.disconnect();
            return;
          }
          if (this.ignore.has(code)) return;
          if (this.reject.has(code)) {
            this.emit(textFrame(Op.reject, String(uid)));
            return;
          }
          const malformed = this.malformed.get(code);
          if (malformed) {
            this.emit(malformed);
            return;
          }
          if (code === Op.identify) {
            client = frame.toString("ascii", 4);
            verified = this.bonds.has(client);
            this.emit(textFrame(verified ? Op.bonded : Op.pin));
          } else if (code === Op.pin) {
            verified = frame.readUInt32LE(4) === this.pin;
            if (verified) this.bonds.add(client);
            this.emit(textFrame(Op.confirm, ""));
            this.emit(textFrame(Op.pinResult, verified ? "1" : "0"));
          } else if (!verified) {
            throw new MonitorError("pin_required");
          } else if (code === Op.energy) {
            this.emit(energyFrame(uid === 255 ? 1 : uid + 1, 999_999));
            this.emit(energyFrame(uid, this.wattHours));
          } else if (code === Op.setTarget) {
            this.values.set(
              Op.target,
              String(this.targetReadback ?? frame.readUInt32LE(4)),
            );
            this.emit(settingConfirmation(uid === 255 ? 1 : uid + 1));
            this.emit(settingConfirmation(uid));
          } else if (code === Op.adjustClock) {
            this.emit(settingConfirmation(uid));
            if (this.clockAfterAdjustment)
              this.emit(textFrame(Op.clock, this.clockAfterAdjustment));
          } else if (this.applySetting(code, frame)) {
            this.emit(settingConfirmation(uid));
          } else {
            const value = this.values.get(code);
            if (value !== undefined) this.emit(textFrame(code, value));
          }
          await Promise.resolve();
        } finally {
          this.writeCount--;
        }
      },
      close: async () => {
        this.closeCount++;
        this.active = false;
        this.onLoss = undefined;
        this.onFrame = undefined;
      },
    };
  }
}
