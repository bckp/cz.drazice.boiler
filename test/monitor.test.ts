import { describe, expect, it, vi } from "vitest";
import { Op, type Field } from "../src/codec";
import {
  ConnectionManager,
  type LinkEvent,
  type Options,
} from "../src/manager";
import { Telemetry, backoff } from "../src/telemetry";
import { BoilerSimulator, textFrame } from "./boiler-simulator";
import type { Measurements } from "../src/session";

function create(
  boiler: BoilerSimulator,
  events: LinkEvent[] = [],
  id: string | undefined = "ABC010",
  options?: Partial<Options>,
) {
  return new ConnectionManager(
    boiler,
    id,
    { pollMs: 30_000, staleMs: 60_000, paused: false, ...options },
    (event) => {
      if (event) events.push(event);
    },
    vi.fn(),
    () => 0,
  );
}

describe("transport lifecycle", () => {
  it("serializes temperature changes with polling and skips duplicate writes", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    boiler.values.set(Op.mode, "1");
    const manager = create(boiler);
    try {
      await manager.refresh();
      const first = manager.setTargetTemperature(60);
      const second = manager.setTargetTemperature(61);
      await Promise.all([first, second, manager.action(false)]);
      await manager.setTargetTemperature(61);
      expect(manager.telemetry.valid().target?.value).toBe(61);
      expect(boiler.maxWrites).toBe(1);
      expect(
        boiler.frames
          .filter((frame) => frame.readUInt16LE() === Op.setTarget)
          .map((frame) => frame.readUInt32LE(4)),
      ).toEqual([60, 61]);
    } finally {
      await manager.stop();
    }
  });

  it("rejects invalid inputs and SMART mode and publishes only actual read-back", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.refresh();
      await expect(manager.setTargetTemperature(55.5)).rejects.toMatchObject({
        code: "temperature_range",
      });
      await expect(manager.setTargetTemperature(55)).rejects.toMatchObject({
        code: "manual_mode_required",
      });
      expect(boiler.operations).not.toContain(Op.setTarget);
      boiler.values.set(Op.mode, "2");
      boiler.targetReadback = 56;
      await expect(manager.setTargetTemperature(55)).rejects.toMatchObject({
        code: "write_unconfirmed",
      });
      expect(manager.telemetry.valid().target?.value).toBe(56);
      expect(manager.available).toBe(true);
    } finally {
      await manager.stop();
    }
  });

  it("checks the clock on schedule and suppresses repeated unconfirmed adjustments", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    vi.setSystemTime(new Date("2026-07-05T22:01:00Z"));
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    const options = { pollMs: 30_000, staleMs: 60_000, paused: false };
    try {
      await manager.refresh();
      boiler.emit(textFrame(Op.clock, "0.00:00:00"));
      await manager.refresh();
      expect(boiler.operations).not.toContain(Op.adjustClock);

      await manager.configure({
        ...options,
        clockTimeZone: () => "Europe/Prague",
        clockIntervalMs: 3_600_000,
      });
      boiler.clockAfterAdjustment = "0.00:01:00";
      await manager.refresh();
      const adjustments = () =>
        boiler.frames.filter(
          (frame) => frame.readUInt16LE() === Op.adjustClock,
        );
      expect(adjustments().map((frame) => frame.readBigInt64LE(4))).toEqual([
        -60n,
      ]);
      expect(manager.telemetry.valid().clock?.value).toBe("0.00:01:00");
      await manager.refresh();
      expect(adjustments()).toHaveLength(1);

      vi.advanceTimersByTime(3_599_999);
      boiler.emit(textFrame(Op.clock, "0.01:02:00"));
      await manager.refresh();
      expect(adjustments()).toHaveLength(1);
      vi.advanceTimersByTime(1);
      boiler.emit(textFrame(Op.clock, "0.01:02:00"));
      boiler.clockAfterAdjustment = "0.01:03:00";
      await manager.refresh();
      expect(manager.diagnostics.lastError).toBe(
        "write_unconfirmed:clock_readback",
      );
      await manager.refresh();
      expect(adjustments().map((frame) => frame.readBigInt64LE(4))).toEqual([
        -60n,
        60n,
      ]);
      expect(manager.available).toBe(true);
    } finally {
      await manager.stop();
      vi.useRealTimers();
    }
  });

  it("serializes new controls and publishes the settings accepted by the heater", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.refresh();
      await Promise.all([
        manager.setHeaterSetting("mode", { mode: "manual" }),
        manager.setHeaterSetting("hdo", { enabled: false }),
      ]);
      expect(boiler.maxWrites).toBe(1);
      const mode = boiler.frames.find(
        (frame) => frame.readUInt16LE() === Op.setMode,
      );
      expect(mode?.readUInt32LE(4)).toBe(2);
      expect(manager.telemetry.valid().mode?.value).toBe("manual");
      expect(manager.telemetry.valid().hdo?.value).toBe(false);

      await manager.setHeaterSetting("program", { low: 38, high: 62 });
      expect(manager.telemetry.valid().programHigh?.value).toBe(62);
      boiler.ignoreChange.add(Op.setProgram);
      await expect(
        manager.setHeaterSetting("program", { low: 39, high: 65 }),
      ).rejects.toMatchObject({
        code: "write_unconfirmed",
        detail: "program_readback",
      });
      expect(manager.telemetry.valid().programLow?.value).toBe(38);

      await manager.setHeaterSetting("holiday", { startsIn: 0, duration: 2 });
      expect(manager.telemetry.valid().holiday?.value).toEqual({
        startsIn: 0,
        duration: 2,
      });
      await manager.setHeaterSetting("cancelHoliday", {});
      expect(manager.telemetry.valid().holiday?.value.duration).toBe(0);
      await manager.setHeaterSetting("antiLegionella", { enabled: false });
      expect(manager.telemetry.valid().antiLegionella?.value).toBe(false);
      const antiLegionella = boiler.frames.find(
        (frame) =>
          frame.readUInt16LE() === Op.antiLegionella && frame.length > 4,
      );
      expect([...antiLegionella!.subarray(4)]).toEqual([1, 0]);

      await manager.setHeaterSetting("resetEnergy", {});
      expect(manager.telemetry.valid().energy?.value).toBe(0);
      const reset = boiler.frames.find(
        (frame) => frame.readUInt16LE() === Op.resetEnergy,
      );
      expect(reset?.readUInt32LE(4)).toBeGreaterThan(0);
      expect(manager.available).toBe(true);
    } finally {
      await manager.stop();
    }
  });

  it("rejects unsupported and invalid settings without sending a write or dropping the link", async () => {
    const boiler = new BoilerSimulator();
    boiler.values.set(Op.firmware, "1.5;B;SYNTHETIC");
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.refresh();
      const count = boiler.operations.length;
      await expect(
        manager.setHeaterSetting("program", { low: 80, high: 40 }),
      ).rejects.toMatchObject({ code: "program_range" });
      await expect(
        manager.setHeaterSetting("holiday", { startsIn: -1, duration: 0 }),
      ).rejects.toMatchObject({ code: "holiday_range" });
      await expect(
        manager.setHeaterSetting("mode", { mode: "stop" }),
      ).rejects.toMatchObject({ code: "invalid_mode" });
      await expect(
        manager.setHeaterSetting("antiLegionella", { enabled: false }),
      ).rejects.toMatchObject({ code: "firmware_unsupported" });
      expect(boiler.operations).toHaveLength(count);
      boiler.reject.add(Op.setHdo);
      await expect(
        manager.setHeaterSetting("hdo", { enabled: false }),
      ).rejects.toMatchObject({ code: "rejected" });
      expect(manager.available).toBe(true);
    } finally {
      await manager.stop();
    }
  });

  it("coalesces poll, manual refresh and concurrent callers; isolates devices", async () => {
    const a = new BoilerSimulator();
    const b = new BoilerSimulator();
    a.bonds.add("ABC010");
    b.bonds.add("ABC011");
    b.values.set(Op.upper, "80");
    const first = create(a);
    const second = create(b, [], "ABC011");
    try {
      const initial = first.refresh();
      expect(first.refresh()).toBe(initial);
      await expect(first.action(true)).rejects.toMatchObject({ code: "busy" });
      await Promise.all([initial, first.action(false), second.refresh()]);
      expect(first.telemetry.valid().upper?.value).toBe(60.2);
      expect(second.telemetry.valid().upper?.value).toBe(80);
      expect(first.available).toBe(true);
      expect(second.available).toBe(true);
      expect(a.operations.filter((code) => code === Op.identify)).toHaveLength(
        1,
      );
      expect([a.maxWrites, b.maxWrites]).toEqual([1, 1]);
      expect(a.frames[0]?.toString("ascii", 4)).toBe("ABC010");
      expect(b.frames[0]?.toString("ascii", 4)).toBe("ABC011");
    } finally {
      await Promise.all([first.stop(), second.stop()]);
    }
    expect(a.active || b.active).toBe(false);
  });

  it("clears live telemetry immediately on link loss and automatically reconnects", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const events: LinkEvent[] = [];
    const manager = create(boiler, events);
    try {
      await manager.refresh();
      boiler.disconnect();
      expect(manager.telemetry.valid()).toEqual({});
      expect(manager.telemetry.status()).toBe("stale");
      expect(manager.available).toBe(false);
      expect(events).toEqual(["link_lost"]);
      await vi.waitFor(() => expect(events).toContain("link_restored"), {
        timeout: 5000,
      });
      expect(boiler.openCount).toBe(2);
      expect(manager.telemetry.status()).toBe("fresh");
      expect(manager.diagnostics).toMatchObject({
        losses: 1,
        reconnects: 1,
        rssi: { value: -76 },
      });
    } finally {
      await manager.stop();
    }
  });

  it("keeps independent readings when a core field is malformed and recovers it later", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const events: LinkEvent[] = [];
    const manager = create(boiler, events);
    try {
      await manager.refresh();
      boiler.values.set(Op.lower, "bad");
      await manager.refresh();
      expect(manager.state).toBe("protocol_error");
      expect(manager.diagnostics.lastError).toBe(
        "protocol:lower:number_format",
      );
      expect(boiler.active).toBe(true);
      expect(events).toEqual([]);
      expect(manager.telemetry.valid().lower).toBeUndefined();
      expect(manager.telemetry.valid().upper?.value).toBe(60.2);
      boiler.values.set(Op.lower, "34");
      await manager.refresh();
      expect(manager.telemetry.valid().lower?.value).toBe(34);
    } finally {
      await manager.stop();
    }
  });

  it("keeps the connection and other readings when the upper probe stops replying", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.refresh();
      expect(manager.telemetry.valid().upper?.value).toBe(60.2);
      boiler.ignore.add(Op.upper);
      await manager.refresh();
      expect(manager.available).toBe(true);
      expect(manager.telemetry.status()).toBe("partial");
      expect(manager.telemetry.valid().upper).toBeUndefined();
      expect(manager.telemetry.valid().lower?.value).toBe(32.5);
      expect(manager.telemetry.valid().target?.value).toBe(65);
      expect(manager.diagnostics.lastError).toBe("timeout:upper:reply");
      await manager.refresh();
      expect(boiler.operations.filter((op) => op === Op.upper)).toHaveLength(2);
      expect(boiler.openCount).toBe(1);
      expect(boiler.closeCount).toBe(0);
    } finally {
      await manager.stop();
    }
  });

  it("cancels an in-progress read when the peripheral disconnects", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      boiler.dropOn = Op.target;
      await expect(manager.refresh()).rejects.toMatchObject({
        code: "disconnected",
      });
      expect(manager.state).toBe("disconnected");
      expect(manager.telemetry.valid()).toEqual({});
      expect(boiler.closeCount).toBe(1);
    } finally {
      await manager.stop();
    }
  });

  it("stops retrying on an explicit PIN requirement and resumes after verified repair", async () => {
    const boiler = new BoilerSimulator();
    const manager = create(boiler);
    const save = vi.fn(async () => {});
    try {
      await expect(manager.refresh()).rejects.toMatchObject({
        code: "pin_required",
      });
      expect(manager.state).toBe("authentication_failed");
      await expect(manager.refresh()).rejects.toMatchObject({
        code: "pin_required",
      });
      expect(boiler.openCount).toBe(1);
      await expect(
        manager.repair("ABC010", async () => "99", save),
      ).rejects.toMatchObject({ code: "pin_invalid" });
      expect(save).not.toHaveBeenCalled();
      await manager.repair("ABC010", async () => "1234", save);
      expect(save).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(manager.telemetry.status()).toBe("fresh"), {
        timeout: 4000,
      });
      await manager.configure({ paused: true, pollMs: 5000, staleMs: 15_000 });
      expect(manager.state).toBe("paused");
      expect(boiler.active).toBe(false);
      await expect(manager.action(true)).rejects.toMatchObject({
        code: "paused",
      });
      await manager.configure({ paused: false, pollMs: 5000, staleMs: 15_000 });
      await manager.action(false);
      expect(manager.telemetry.status()).toBe("fresh");
    } finally {
      await manager.stop();
    }
  });

  it("rate limits repeated manual actions and permits an intentional reconnection", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.refresh();
      const reconnect = manager.action(true);
      await expect(manager.action(true)).rejects.toMatchObject({
        code: "backoff",
      });
      await reconnect;
      expect(boiler.openCount).toBe(2);
      expect(boiler.closeCount).toBe(1);
    } finally {
      await manager.stop();
    }
  });
});

describe("telemetry watchdog", () => {
  it("calculates power between energy readings and discards intervals across resets or gaps", () => {
    let now = 1_000;
    const telemetry = new Telemetry(60_000, () => now);
    const energy = (value: number, at = now, invalid: Field[] = []) =>
      telemetry.accept({
        samples: { energy: { value, at } },
        errors: [],
        invalid,
      });

    energy(12);
    expect(telemetry.averagePower).toBeUndefined();
    now += 30_000;
    energy(12.018);
    expect(telemetry.averagePower).toEqual({ watts: 2160, durationMs: 30_000 });
    energy(10, now - 1);
    expect(telemetry.averagePower?.watts).toBe(2160);

    now += 30_000;
    energy(0);
    expect(telemetry.averagePower).toBeUndefined();
    now += 30_000;
    energy(0);
    expect(telemetry.averagePower).toEqual({ watts: 0, durationMs: 30_000 });
    energy(0, now, ["energy"]);
    expect(telemetry.averagePower).toBeUndefined();

    now += 30_000;
    energy(0.001);
    expect(telemetry.averagePower?.watts).toBe(120);
    now += 60_000;
    expect(telemetry.averagePower).toBeUndefined();
    telemetry.invalidate();
    energy(0.01);
    expect(telemetry.averagePower).toBeUndefined();
  });

  it("uses per-value timestamps, invalidation, then recovery without synthetic readings", () => {
    let now = 10_000;
    const watchdog = new Telemetry(60_000, () => now);
    expect(watchdog.status()).toBe("waiting");
    const samples: Measurements = {
      upper: { value: 78, at: now - 1 },
      lower: { value: 30, at: now },
      target: { value: 65, at: now },
      heating: { value: true, at: now },
      mode: { value: "manual", at: now },
      errors: { value: 0, at: now },
      anode: { value: 0, at: now - 2000 },
    };
    watchdog.accept({ samples, invalid: [], errors: [] });
    expect(watchdog.status()).toBe("fresh");
    expect(watchdog.lastSuccess).toBe(10_000);
    expect(watchdog.valid().anode?.value).toBe(0);
    watchdog.accept({ samples: {}, invalid: ["lower"], errors: [] });
    expect(watchdog.status()).toBe("partial");
    expect(watchdog.valid().lower).toBeUndefined();
    now += 60_000;
    expect(watchdog.status()).toBe("stale");
    expect(watchdog.valid()).toEqual({});
    watchdog.accept({
      samples: { upper: { value: 70, at: now } },
      invalid: [],
      errors: [],
    });
    expect(watchdog.valid().upper?.value).toBe(70);
    expect(watchdog.lastSuccess).toBe(10_000);
  });
  it("exponentially backs off with capped jitter", () => {
    expect([1, 2, 3, 4].map((count) => backoff(count, () => 0))).toEqual([
      1500, 3000, 6000, 12000,
    ]);
    expect(backoff(1, () => 1)).toBe(2000);
    expect(backoff(1_000, () => 1)).toBe(120_000);
  });
});

it("terminates a silent but connected session after a core reply timeout", async () => {
  const boiler = new BoilerSimulator();
  boiler.bonds.add("ABC010");
  const manager = create(boiler);
  try {
    await manager.refresh();
    boiler.ignore.add(Op.errors);
    await expect(manager.refresh()).rejects.toMatchObject({
      code: "protocol",
      detail: "errors:reply",
    });
    expect(manager.state).toBe("protocol_error");
    expect(manager.available).toBe(false);
    expect(boiler.active).toBe(false);
    expect(manager.telemetry.valid()).toEqual({});
    await expect(manager.refresh()).rejects.toMatchObject({ code: "backoff" });
  } finally {
    await manager.stop();
  }
});
