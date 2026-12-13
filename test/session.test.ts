import { describe, expect, it, vi } from "vitest";
import { Op } from "../src/codec";
import { BoilerSession } from "../src/session";
import { verify } from "../src/manager";
import { BoilerSimulator, textFrame } from "./boiler-simulator";

describe("boiler session", () => {
  it.each([
    { mode: "1", enabled: true, hdo: "0", expected: "1" },
    { mode: "2", enabled: true, hdo: "1", expected: "2" },
    { mode: "2", enabled: false, hdo: "1", expected: "5" },
    { mode: "5", enabled: false, hdo: "1", expected: "5" },
    { mode: "5", enabled: true, hdo: "0", expected: "1" },
    { mode: "5", enabled: true, hdo: "1", expected: "2" },
  ])(
    "applies Quick Action $enabled in mode $mode with HDO $hdo only when needed",
    async ({ mode, enabled, hdo, expected }) => {
      const boiler = new BoilerSimulator();
      boiler.bonds.add("FE1234");
      boiler.values.set(Op.mode, mode);
      boiler.values.set(Op.hdo, hdo);
      const session = new BoilerSession(boiler, vi.fn());
      try {
        await session.open(vi.fn());
        await session.authenticate("FE1234");
        for (let i = 0; i < 2; i++) {
          expect((await session.setManualEnabled(enabled)).confirmed).toBe(
            true,
          );
          expect(boiler.values.get(Op.mode)).toBe(expected);
        }
        expect(
          boiler.operations.filter((op) => op === Op.setMode),
        ).toHaveLength(mode === expected ? 0 : 1);
      } finally {
        await session.close();
      }
    },
  );

  it("preserves SMART selected on the heater during the quick action HDO read", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("FE1234");
    boiler.values.set(Op.mode, "5");
    const session = new BoilerSession(
      {
        async open(onFrame, onLoss, signal) {
          const link = await boiler.open(onFrame, onLoss, signal);
          return {
            ...link,
            async write(frame) {
              if (frame.readUInt16LE() === Op.hdo)
                boiler.values.set(Op.mode, "3");
              await link.write(frame);
            },
          };
        },
      },
      vi.fn(),
    );
    try {
      await session.open(vi.fn());
      await session.authenticate("FE1234");
      const start = boiler.operations.length;
      const result = await session.setManualEnabled(true);
      expect(result.samples.mode?.value).toBe("smart");
      expect(boiler.operations.slice(start)).toEqual([
        Op.mode,
        Op.hdo,
        Op.mode,
      ]);
      expect(boiler.values.get(Op.mode)).toBe("3");
    } finally {
      await session.close();
    }
  });

  it("resumes optional polling after the last field when the time budget runs out", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const boiler = new BoilerSimulator();
    boiler.bonds.add("FE1234");
    const session = new BoilerSession(
      {
        async open(onFrame, onLoss, signal) {
          const link = await boiler.open(onFrame, onLoss, signal);
          return {
            ...link,
            async write(frame) {
              await link.write(frame);
              vi.advanceTimersByTime(150);
            },
          };
        },
      },
      vi.fn(),
    );
    try {
      await session.open(vi.fn());
      await session.authenticate("FE1234");
      expect(
        Object.keys((await session.collectOptional(0, 100)).samples),
      ).toEqual(["firmware"]);
      expect(
        Object.keys((await session.collectOptional(0, 100)).samples),
      ).toEqual(["model"]);
      expect(
        Object.keys((await session.collectOptional(0, 100)).samples),
      ).toEqual(["volume"]);
    } finally {
      await session.close();
      vi.useRealTimers();
    }
  });

  it("reads heater identity once per connection and continues to poll live fields", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("FE1234");
    for (let connection = 1; connection <= 2; connection++) {
      const session = new BoilerSession(boiler, vi.fn());
      try {
        await session.open(vi.fn());
        await session.authenticate("FE1234");
        const first = await session.collectOptional(0);
        const next = await session.collectOptional(0);
        expect(first.samples.firmware?.value.version).toBe("1.6");
        expect(first.samples.model?.value).toBe("OKHE 160 SMART");
        expect(next.samples.firmware).toBeUndefined();
        expect(next.samples.model).toBeUndefined();
        expect(next.samples.hdo?.value).toBe(true);
        for (const op of [Op.firmware, Op.model])
          expect(
            boiler.operations.filter((value) => value === op),
          ).toHaveLength(connection);
      } finally {
        await session.close();
      }
    }
  });

  it("keeps the reply window open while Homey sends the upper probe request", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("FE1234");
    let started = () => {};
    let finishWrite = () => {};
    const writeStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const delayedWrite = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    const session = new BoilerSession(
      {
        async open(onFrame, onLoss, signal) {
          const link = await boiler.open(onFrame, onLoss, signal);
          return {
            ...link,
            async write(frame) {
              if (frame.readUInt16LE() === Op.upper) {
                started();
                await delayedWrite;
              }
              await link.write(frame);
            },
          };
        },
      },
      vi.fn(),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await session.open(vi.fn());
      await session.authenticate("FE1234");
      const coreRead = session.collectCore();
      await writeStarted;
      await vi.advanceTimersByTimeAsync(6_000);
      finishWrite();
      const core = await coreRead;
      expect(core.errors).toEqual([]);
      expect(core.samples.upper?.value).toBe(60.2);
      expect(core.samples.target?.value).toBe(65);
    } finally {
      finishWrite();
      await session.close();
      vi.useRealTimers();
    }
  });

  it("requests PIN once, reads a complete dataset, and never sends a configuration operation", async () => {
    const boiler = new BoilerSimulator();
    const pin = vi.fn(async () => "001234");
    const session = new BoilerSession(boiler, vi.fn());
    await session.open(vi.fn());
    await session.authenticate("FE1234", pin);
    boiler.emit(textFrame(Op.clock, "1.07:45:00"));
    const core = await session.collectCore();
    const result = await session.collectOptional();
    expect(result.invalid).toEqual([]);
    expect({ ...core.samples, ...result.samples }).toMatchObject({
      upper: { value: 60.2 },
      lower: { value: 32.5 },
      energy: { value: 123.456 },
      clock: { value: "1.07:45:00" },
      anode: { value: 0.35 },
      mode: { value: "smart" },
    });
    expect(boiler.operations).toEqual([
      68, 53, 5, 4, 9, 6, 8, 7, 3, 2, 83, 20, 33, 15, 10, 82, 60, 76, 94, 93,
    ]);
    expect(boiler.maxWrites).toBe(1);
    expect((await session.collectOptional(0, 0)).samples).toEqual({});
    boiler.emit(textFrame(Op.clock, "invalid"));
    expect((await session.collectOptional(0, 0)).invalid).toEqual(["clock"]);
    expect((await session.collectOptional(0, 0)).invalid).toEqual([]);
    boiler.emit(textFrame(Op.clock, "1.07:46:00"));
    expect((await session.collectOptional(0, 0)).samples.clock?.value).toBe(
      "1.07:46:00",
    );
    expect(pin).toHaveBeenCalledOnce();
    await session.close();
    const verified = await verify(boiler, "FE1234", pin, vi.fn());
    await verified.session.close();
    expect(pin).toHaveBeenCalledOnce();
    expect(boiler.active).toBe(false);
  });

  it("rejects PIN and distinguishes repair from ordinary reconnect", async () => {
    const boiler = new BoilerSimulator();
    await expect(
      verify(boiler, "FE1234", async () => "42", vi.fn()),
    ).rejects.toMatchObject({ code: "pin_invalid" });
    const session = new BoilerSession(boiler, vi.fn());
    await session.open(vi.fn());
    await expect(session.authenticate("FE1234")).rejects.toMatchObject({
      code: "pin_required",
    });
    await expect(session.collectCore()).rejects.toMatchObject({
      code: "pin_required",
    });
    await session.close();
    expect(boiler.closeCount).toBe(2);
  });

  it("reports a failed mode reading and does not complete pairing", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("FE1234");
    boiler.values.set(Op.mode, "invalid");
    const report = vi.fn();
    await expect(
      verify(boiler, "FE1234", vi.fn(), report),
    ).rejects.toMatchObject({
      code: "protocol",
      detail: "pair_telemetry",
    });
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "protocol",
        detail: "mode:number_format",
      }),
    );
    expect(boiler.active).toBe(false);
  });

  it("pairs after a correct PIN when a setpoint reply is missing but fault status and mode are valid", async () => {
    const boiler = new BoilerSimulator();
    boiler.ignore.add(Op.target);
    const report = vi.fn();
    const pins = vi.fn(async () => "1234");
    const verified = await verify(boiler, "FE1234", pins, report);
    await verified.session.close();
    expect(pins).toHaveBeenCalledOnce();
    expect(boiler.operations).toContain(Op.heating);
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ code: "timeout", detail: "target:reply" }),
    );
    expect(boiler.active).toBe(false);
  });

  it("reports a missing PIN result without sending the PIN again", async () => {
    const boiler = new BoilerSimulator();
    boiler.ignore.add(Op.pin);
    await expect(
      verify(boiler, "FE1234", async () => "1234", vi.fn()),
    ).rejects.toMatchObject({
      code: "timeout",
      detail: "pin_result_reply",
    });
    expect(boiler.operations).toEqual([Op.identify, Op.pin]);
  });

  it("lets cancellation or link loss interrupt the PIN wait", async () => {
    const boiler = new BoilerSimulator();
    const controller = new AbortController();
    const pin = vi.fn(() => {
      controller.abort();
      return new Promise<string>(() => {});
    });
    await expect(
      verify(boiler, "FE1234", pin, vi.fn(), controller.signal),
    ).rejects.toMatchObject({ code: "disconnected" });
    expect(boiler.active).toBe(false);
  });

  it("accepts PIN entry near the end of the one-minute window", async () => {
    vi.useFakeTimers();
    const boiler = new BoilerSimulator();
    const session = new BoilerSession(boiler, vi.fn());
    try {
      await session.open(vi.fn());
      const authenticate = session.authenticate(
        "FE1234",
        () => new Promise((submit) => setTimeout(() => submit("1234"), 55_000)),
      );
      void authenticate.catch(() => {});
      await vi.advanceTimersByTimeAsync(55_000);
      await authenticate;
      expect(boiler.bonds.has("FE1234")).toBe(true);
    } finally {
      await session.close();
      vi.useRealTimers();
    }
  });

  it("keeps valid fault telemetry and withholds a plausible value from a failed probe", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("FE1234");
    boiler.values.set(Op.errors, "2");
    boiler.values.set(Op.firmware, "1.5;B;SYNTHETIC");
    boiler.reject.add(Op.anode);
    boiler.malformed.set(Op.volume, Buffer.from("83xx"));
    const session = new BoilerSession(boiler, vi.fn());
    await session.open(vi.fn());
    await session.authenticate("FE1234");
    const collected = await session.collectCore();
    const supplemental = await session.collectOptional();
    expect(collected.invalid).toEqual(["upper"]);
    expect(supplemental.invalid).toEqual(["antiLegionella", "volume", "anode"]);
    expect(collected.samples.errors?.value).toBe(2);
    expect(collected.samples.lower?.value).toBe(32.5);
    expect(boiler.operations).not.toContain(Op.antiLegionella);
    expect(boiler.operations).not.toContain(Op.upper);
    await session.close();
  });

  it("times out a missing optional reply and applies cooldown without invalidating core data", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("FE1234");
    boiler.ignore.add(Op.holiday);
    const session = new BoilerSession(boiler, vi.fn());
    await session.open(vi.fn());
    await session.authenticate("FE1234");
    const core = await session.collectCore();
    const result = await session.collectOptional();
    expect(result.errors).toContainEqual(
      expect.objectContaining({ code: "timeout", detail: "holiday:reply" }),
    );
    expect(core.samples.heating?.value).toBe(true);
    await session.collectOptional();
    expect(boiler.operations.filter((op) => op === Op.holiday)).toHaveLength(1);
    await session.close();
  });
});
