import { describe, expect, it, vi } from "vitest";
import { Op, type Field } from "../src/codec";
import {
  ConnectionManager,
  type LinkEvent,
  type Options,
} from "../src/manager";
import { nextAgeChange } from "../src/presentation";
import { Telemetry, backoff } from "../src/telemetry";
import { BoilerSimulator, textFrame } from "./boiler-simulator";
import { BoilerSession, type Measurements } from "../src/session";

function create(
  boiler: BoilerSimulator,
  events: LinkEvent[] = [],
  id: string | undefined = "ABC010",
  options?: Partial<Options>,
) {
  return new ConnectionManager(
    boiler,
    id,
    {
      pollMs: 30_000,
      staleMs: 60_000,
      paused: false,
      queueControls: true,
      ...options,
    },
    (event) => {
      if (event) events.push(event);
    },
    vi.fn(),
    () => 0,
  );
}

describe("transport lifecycle", () => {
  it("only keeps offline commands with consent and drops them when the option is disabled", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const defaults = { pollMs: 30_000, staleMs: 60_000, paused: false };
    const manager = new ConnectionManager(
      boiler,
      "ABC010",
      defaults,
      vi.fn(),
      vi.fn(),
    );
    try {
      await expect(
        manager.setTargetTemperature(59, "control"),
      ).rejects.toMatchObject({ code: "disconnected" });
      await expect(
        manager.setHeaterSetting("mode", { mode: "manual" }, "control"),
      ).rejects.toMatchObject({ code: "disconnected" });
      expect(manager.pendingTarget).toBeUndefined();
      await manager.configure({ ...defaults, queueControls: true });
      await manager.setHeaterSetting("mode", { mode: "manual" }, "control");
      await manager.setTargetTemperature(59, "control");
      expect(manager.pendingTarget).toBe(59);
      await manager.configure(defaults);
      expect(manager.pendingTarget).toBeUndefined();
      expect(manager.pendingMode).toBeUndefined();
      await manager.refresh();
      expect(boiler.operations).not.toContain(Op.setMode);
      expect(boiler.operations).not.toContain(Op.setTarget);
    } finally {
      await manager.stop();
    }
  });

  it("coalesces a burst of refreshes during a write into one poll", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    boiler.values.set(Op.mode, "1");
    const manager = create(boiler);
    try {
      await manager.refresh();
      const write = manager.setTargetTemperature(54, "control");
      const reads = Array.from({ length: 100 }, () => manager.refresh());
      expect(new Set(reads).size).toBe(1);
      await Promise.all([write, ...reads]);
      expect(boiler.operations.filter((op) => op === Op.errors)).toHaveLength(
        2,
      );
      expect(boiler.maxWrites).toBe(1);
    } finally {
      await manager.stop();
    }
  });
  it("rechecks a pending target if Manual is selected during its mode read", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    const open = boiler.open.bind(boiler);
    let firstMode = true;
    vi.spyOn(boiler, "open").mockImplementationOnce(async (...args) => {
      const link = await open(...args);
      return {
        ...link,
        async write(frame) {
          if (firstMode && frame.readUInt16LE() === Op.mode) {
            firstMode = false;
            await manager.setHeaterSetting(
              "mode",
              { mode: "manual" },
              "control",
            );
          }
          await link.write(frame);
        },
      };
    });
    try {
      await manager.setTargetTemperature(59, "control");
      await manager.refresh();
      expect(
        boiler.operations.filter(
          (op) => op === Op.setMode || op === Op.setTarget,
        ),
      ).toEqual([Op.setMode, Op.setTarget]);
      expect(boiler.values.get(Op.mode)).toBe("2");
      expect(boiler.values.get(Op.target)).toBe("59");
      expect(manager.pendingTarget).toBeUndefined();
      expect(manager.diagnostics.lastError).toBeUndefined();
    } finally {
      await manager.stop();
    }
  });

  it.each([
    { type: "mode", outcome: "mismatch" },
    { type: "mode", outcome: "reject" },
    { type: "target", outcome: "confirmed" },
    { type: "target", outcome: "mismatch" },
    { type: "target", outcome: "reject" },
  ])(
    "honors the $type response before an SDK failure ($outcome)",
    async ({ type, outcome }) => {
      const boiler = new BoilerSimulator();
      boiler.bonds.add("ABC010");
      boiler.values.set(Op.mode, "1");
      const write = type === "mode" ? Op.setMode : Op.setTarget;
      const read = type === "mode" ? Op.mode : Op.target;
      if (outcome === "reject") boiler.reject.add(write);
      if (outcome === "mismatch") {
        boiler.ignoreChange.add(write);
        boiler.targetReadback = 61;
      }
      const manager = create(boiler);
      const open = boiler.open.bind(boiler);
      vi.spyOn(boiler, "open").mockImplementationOnce(async (...args) => {
        const link = await open(...args);
        return {
          ...link,
          async write(frame) {
            await link.write(frame);
            if (
              boiler.operations.includes(write) &&
              frame.readUInt16LE() === (outcome === "reject" ? write : read)
            ) {
              boiler.disconnect();
              throw new Error("SDK failed after notification");
            }
          },
        };
      });
      try {
        if (type === "mode")
          await manager.setHeaterSetting(
            "mode",
            { mode: "program" },
            "control",
          );
        else await manager.setTargetTemperature(59, "control");
        await expect(manager.refresh()).rejects.toMatchObject({
          code: "disconnected",
        });
        expect(manager.pendingMode).toBeUndefined();
        expect(manager.pendingTarget).toBeUndefined();
        expect(manager.telemetry.valid()).toEqual({});
        if (outcome !== "reject") {
          expect(manager.lastControls.mode?.value).toBe("manual");
          if (type === "target")
            expect(manager.lastControls.target?.value).toBe(
              outcome === "confirmed" ? 59 : 61,
            );
        }
        expect(boiler.closeCount).toBe(1);
        expect(boiler.operations.filter((op) => op === write)).toHaveLength(1);
      } finally {
        await manager.stop();
      }
    },
  );

  it.each([
    { deferred: false, confirmed: true },
    { deferred: false, confirmed: false },
    { deferred: true, confirmed: true },
    { deferred: true, confirmed: false },
  ])(
    "finishes a mode request when loss follows the reply (deferred=$deferred, confirmed=$confirmed)",
    async ({ deferred, confirmed }) => {
      const boiler = new BoilerSimulator();
      boiler.bonds.add("ABC010");
      if (!confirmed) boiler.ignoreChange.add(Op.setMode);
      const manager = create(boiler);
      const open = boiler.open.bind(boiler);
      vi.spyOn(boiler, "open").mockImplementationOnce(async (...args) => {
        const link = await open(...args);
        return {
          ...link,
          async write(frame) {
            await link.write(frame);
            if (
              frame.readUInt16LE() === Op.mode &&
              boiler.operations.includes(Op.setMode)
            )
              boiler.disconnect();
          },
        };
      });
      try {
        if (!deferred) await manager.refresh();
        const choice = manager.setHeaterSetting(
          "mode",
          { mode: "program" },
          "control",
        );
        if (deferred) {
          await choice;
          await expect(manager.refresh()).rejects.toMatchObject({
            code: "disconnected",
          });
        } else if (confirmed) await choice;
        else
          await expect(choice).rejects.toMatchObject({
            code: "write_unconfirmed",
            detail: "mode_readback",
          });
        expect(manager.pendingMode).toBeUndefined();
        expect(manager.telemetry.valid()).toEqual({});
        expect(manager.lastControls.mode?.value).toBe(
          confirmed ? "program" : "smart",
        );
        expect(boiler.closeCount).toBe(1);
        expect(boiler.values.get(Op.mode)).toBe(confirmed ? "6" : "3");
        expect(
          boiler.operations.filter((op) => op === Op.setMode),
        ).toHaveLength(1);
      } finally {
        await manager.stop();
      }
    },
  );

  it("serializes a connected Flow behind a mode being restored without buffering the Flow", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.setHeaterSetting("mode", { mode: "manual" }, "control");
      const reconnect = manager.refresh();
      await vi.waitFor(() => expect(manager.available).toBe(true), {
        interval: 5,
      });
      expect(manager.pendingMode).toBe("manual");
      const flow = manager.setHeaterSetting("mode", { mode: "program" });
      expect(manager.pendingMode).toBe("manual");
      await Promise.all([reconnect, flow]);
      expect(manager.pendingMode).toBeUndefined();
      expect(
        boiler.frames
          .filter((frame) => frame.readUInt16LE() === Op.setMode)
          .map((frame) => frame.readUInt32LE(4)),
      ).toEqual([2, 6]);
      expect(manager.telemetry.valid().mode?.value).toBe("program");
      expect(boiler.maxWrites).toBe(1);
    } finally {
      await manager.stop();
    }
  });

  it("keeps a connected Flow waiting through replacement of an offline mode", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.setHeaterSetting("mode", { mode: "manual" }, "control");
      const reconnect = manager.refresh();
      await vi.waitFor(() => expect(boiler.operations).toContain(Op.hdo), {
        interval: 5,
      });
      const flow = manager.setHeaterSetting("program", { low: 35, high: 63 });
      await manager.setHeaterSetting("mode", { mode: "antifreeze" }, "control");
      await Promise.all([reconnect, flow]);
      expect(manager.pendingMode).toBeUndefined();
      expect(
        boiler.operations.filter(
          (op) => op === Op.setMode || op === Op.setProgram,
        ),
      ).toEqual([Op.setMode, Op.setProgram]);
      expect(boiler.values.get(Op.mode)).toBe("5");
      expect(boiler.values.get(Op.programHigh)).toBe("63");
      expect(boiler.maxWrites).toBe(1);
    } finally {
      await manager.stop();
    }
  });

  it("keeps a control if the connection drops while it waits for a slow poll to close", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    let release!: () => void;
    const closing = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await manager.refresh();
      vi.useFakeTimers();
      vi.spyOn(BoilerSession.prototype, "collectCore").mockResolvedValueOnce({
        samples: {},
        invalid: [],
        errors: [],
      });
      const close = BoilerSession.prototype.close;
      vi.spyOn(BoilerSession.prototype, "close").mockImplementationOnce(
        async function (this: BoilerSession) {
          await close.call(this);
          await closing;
        },
      );
      const poll = expect(manager.refresh()).rejects.toMatchObject({
        code: "disconnected",
      });
      const write = manager.setHeaterSetting(
        "mode",
        { mode: "program" },
        "control",
      );
      boiler.disconnect();
      await vi.advanceTimersByTimeAsync(3001);
      await write;
      expect(manager.pendingMode).toBe("program");
      expect(boiler.operations).not.toContain(Op.setMode);
      release();
      await poll;
    } finally {
      release();
      vi.restoreAllMocks();
      await manager.stop();
      vi.useRealTimers();
    }
  });

  it("drops the dependent target if a buffered Manual change is rejected", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    boiler.reject.add(Op.setMode);
    const manager = create(boiler);
    try {
      await manager.setHeaterSetting("mode", { mode: "manual" }, "control");
      await manager.setTargetTemperature(52, "control");
      await manager.refresh();
      expect(manager.diagnostics.lastError).toBe("rejected:mode");
      expect(manager.pendingMode).toBeUndefined();
      expect(manager.pendingTarget).toBeUndefined();
      expect(manager.telemetry.valid().mode?.value).toBe("smart");
      expect(boiler.operations).not.toContain(Op.setTarget);
    } finally {
      await manager.stop();
    }
  });

  it("checks expiry immediately before sending a buffered target", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    boiler.values.set(Op.mode, "1");
    const manager = create(boiler);
    const now = performance.now.bind(performance);
    const open = boiler.open.bind(boiler);
    vi.spyOn(boiler, "open").mockImplementationOnce(async (...args) => {
      const link = await open(...args);
      return {
        ...link,
        async write(frame) {
          await link.write(frame);
          if (frame.readUInt16LE() === Op.target)
            vi.spyOn(performance, "now").mockImplementation(
              () => now() + 300_001,
            );
        },
      };
    });
    try {
      await manager.setTargetTemperature(56, "control");
      await manager.refresh();
      expect(manager.pendingTarget).toBeUndefined();
      expect(manager.diagnostics.lastError).toBe("timeout:deferred_target");
      expect(boiler.operations).not.toContain(Op.setTarget);
      expect(manager.available).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await manager.stop();
    }
  });

  it("keeps the last offline controls across a failed connection and restores mode before temperature", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      boiler.unavailable = true;
      await manager.setHeaterSetting("mode", { mode: "program" }, "control");
      await expect(manager.refresh()).rejects.toMatchObject({
        code: "not_found",
      });
      expect(manager.pendingMode).toBe("program");
      await manager.setHeaterSetting("mode", { mode: "manual" }, "control");
      await manager.setTargetTemperature(51, "control");
      await manager.setTargetTemperature(57, "control");
      await expect(
        manager.setTargetTemperature(39, "control"),
      ).rejects.toMatchObject({ code: "temperature_range" });
      expect(manager.pendingTarget).toBe(57);
      expect(manager.telemetry.valid()).toEqual({});
      expect(boiler.operations).toEqual([]);
      boiler.unavailable = false;
      await vi.waitFor(() => expect(manager.pendingTarget).toBeUndefined(), {
        timeout: 5000,
      });
      expect(manager.pendingMode).toBeUndefined();
      expect(boiler.operations.slice(0, 9)).toEqual([
        Op.identify,
        Op.hdo,
        Op.mode,
        Op.setMode,
        Op.mode,
        Op.mode,
        Op.target,
        Op.setTarget,
        Op.target,
      ]);
      expect(boiler.values.get(Op.mode)).toBe("2");
      expect(manager.telemetry.valid().target?.value).toBe(57);
      expect(boiler.maxWrites).toBe(1);
      expect(boiler.openCount).toBe(2);
    } finally {
      await manager.stop();
    }
  });

  it("does not buffer Flow or Quick Action and cancels a stale target when Program is selected", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await expect(manager.setTargetTemperature(48)).rejects.toMatchObject({
        code: "disconnected",
      });
      await expect(
        manager.setHeaterSetting("mode", { mode: "manual" }),
      ).rejects.toMatchObject({ code: "disconnected" });
      await expect(manager.setManualEnabled(true)).rejects.toMatchObject({
        code: "disconnected",
      });
      expect(manager.pendingMode).toBeUndefined();
      expect(manager.pendingTarget).toBeUndefined();
      await manager.setTargetTemperature(55, "control");
      await manager.setHeaterSetting("mode", { mode: "program" }, "control");
      await expect(
        manager.setTargetTemperature(57, "control"),
      ).rejects.toMatchObject({ code: "manual_mode_required" });
      await manager.refresh();
      expect(boiler.values.get(Op.mode)).toBe("6");
      expect(boiler.operations).not.toContain(Op.setTarget);
      expect(manager.pendingTarget).toBeUndefined();
    } finally {
      await manager.stop();
    }
  });

  it("rechecks the actual mode before delivering an offline temperature", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.setTargetTemperature(51, "control");
      await manager.refresh();
      expect(manager.diagnostics.lastError).toBe("manual_mode_required");
      expect(manager.pendingTarget).toBeUndefined();
      expect(boiler.operations).not.toContain(Op.setTarget);
      expect(manager.available).toBe(true);
    } finally {
      await manager.stop();
    }
  });

  it("skips a superseded mode even if it is replaced between the preflight read and BLE write", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.setHeaterSetting("mode", { mode: "manual" }, "control");
      const poll = manager.refresh();
      await vi.waitFor(() => expect(boiler.operations).toContain(Op.mode), {
        interval: 5,
      });
      const refresh = manager
        .action(false)
        .then(() => manager.telemetry.valid());
      await manager.setHeaterSetting("mode", { mode: "program" }, "control");
      await expect(refresh).resolves.toMatchObject({
        mode: { value: "program" },
        upper: { value: 60.2 },
      });
      await poll;
      expect(manager.pendingMode).toBeUndefined();
      expect(boiler.operations.filter((op) => op === Op.setMode)).toHaveLength(
        1,
      );
      expect(boiler.values.get(Op.mode)).toBe("6");
    } finally {
      await manager.stop();
    }
  });

  it("reconciles an unacknowledged mode after link loss without sending it twice", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    const original = boiler.open.bind(boiler);
    vi.spyOn(boiler, "open").mockImplementationOnce(async (...args) => {
      const link = await original(...args);
      return {
        ...link,
        async write(frame) {
          await link.write(frame);
          if (frame.readUInt16LE() === Op.setMode) boiler.dropOn = Op.mode;
        },
      };
    });
    try {
      await manager.refresh();
      await manager.setHeaterSetting("mode", { mode: "program" }, "control");
      expect(manager.pendingMode).toBe("program");
      await vi.waitFor(() => expect(manager.pendingMode).toBeUndefined(), {
        timeout: 5000,
      });
      expect(boiler.operations.filter((op) => op === Op.setMode)).toHaveLength(
        1,
      );
      expect(manager.telemetry.valid().mode?.value).toBe("program");
    } finally {
      await manager.stop();
    }
  });

  it("expires the last offline choice on its own without another user request", async () => {
    vi.useFakeTimers();
    const boiler = new BoilerSimulator();
    boiler.unavailable = true;
    const manager = create(boiler);
    try {
      await manager.setHeaterSetting("mode", { mode: "manual" }, "control");
      await vi.advanceTimersByTimeAsync(60_000);
      await manager.setTargetTemperature(59, "control");
      await vi.advanceTimersByTimeAsync(240_000);
      expect(manager.pendingMode).toBeUndefined();
      expect(manager.pendingTarget).toBe(59);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(manager.pendingTarget).toBeUndefined();
      expect(manager.diagnostics.lastError).toBe("timeout:deferred_target");
    } finally {
      await manager.stop();
      vi.useRealTimers();
    }
  });

  it("expires offline choices after five minutes and cancels on pause, PIN or stop", async () => {
    const boiler = new BoilerSimulator();
    const manager = create(boiler);
    const queue = () =>
      manager.setHeaterSetting("mode", { mode: "program" }, "control");
    try {
      await queue();
      const now = performance.now.bind(performance);
      const time = vi
        .spyOn(performance, "now")
        .mockImplementation(() => now() + 300_001);
      await manager.setTargetTemperature(55, "control");
      time.mockRestore();
      expect(manager.pendingMode).toBeUndefined();
      expect(manager.diagnostics.lastError).toBe("timeout:deferred_mode");
      const config = {
        pollMs: 30_000,
        staleMs: 60_000,
        queueControls: true,
        paused: true,
      };
      await manager.configure(config);
      expect(manager.pendingTarget).toBeUndefined();
      await expect(queue()).rejects.toMatchObject({ code: "paused" });
      await manager.configure({ ...config, paused: false });
      await queue();
      await expect(manager.refresh()).rejects.toMatchObject({
        code: "pin_required",
      });
      expect(manager.pendingMode).toBeUndefined();
      await expect(queue()).rejects.toMatchObject({ code: "pin_required" });
      expect(boiler.operations).not.toContain(Op.setMode);
    } finally {
      vi.restoreAllMocks();
      await manager.stop();
    }
    const next = create(boiler);
    await next.setTargetTemperature(55, "control");
    await next.stop();
    expect(next.pendingTarget).toBeUndefined();
  });

  it("yields polling between requests and confirms the control on the current session", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    boiler.values.set(Op.mode, "1");
    const manager = create(boiler);
    try {
      await manager.refresh();
      const start = boiler.operations.length;
      const poll = manager.refresh();
      const write = manager.setTargetTemperature(56, "control");
      await Promise.all([poll, write]);
      expect(boiler.operations.slice(start, start + 4)).toEqual([
        Op.errors,
        Op.mode,
        Op.setTarget,
        Op.target,
      ]);
      expect(manager.telemetry.valid().target?.value).toBe(56);
      expect(boiler.maxWrites).toBe(1);
      expect(boiler.openCount).toBe(1);
      await vi.waitFor(() =>
        expect(boiler.operations.slice(start + 4)).toContain(Op.errors),
      );
    } finally {
      await manager.stop();
    }
  });

  it("drops an expired control before sending it, even when polling later completes", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    boiler.values.set(Op.mode, "1");
    const manager = create(boiler);
    try {
      await manager.refresh();
      vi.useFakeTimers();
      let finish!: () => void;
      vi.spyOn(BoilerSession.prototype, "collectCore").mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () =>
              resolve({
                samples: { mode: { value: "manual", at: Date.now() } },
                invalid: [],
                errors: [],
              });
          }),
      );
      const poll = manager.refresh();
      const result = expect(
        manager.setHeaterSetting("mode", { mode: "smart" }, "control"),
      ).rejects.toMatchObject({ code: "busy" });
      await vi.advanceTimersByTimeAsync(3001);
      await result;
      finish();
      await poll;
      expect(boiler.operations).not.toContain(Op.setMode);
      expect(manager.available).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await manager.stop();
      vi.useRealTimers();
    }
  });

  it("keeps a Flow refresh pending when its poll yields to a control", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    boiler.values.set(Op.mode, "1");
    const manager = create(boiler);
    try {
      await manager.refresh();
      boiler.values.set(Op.lower, "36.7");
      const poll = manager.refresh();
      const observed = manager
        .action(false)
        .then(() => manager.telemetry.valid());
      const write = manager.setTargetTemperature(59, "control");
      await Promise.all([poll, write]);
      await expect(observed).resolves.toMatchObject({
        lower: { value: 36.7 },
        target: { value: 59 },
      });
      expect(boiler.maxWrites).toBe(1);
    } finally {
      await manager.stop();
    }
  });

  it("keeps a later Flow refresh behind both queued controls", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    boiler.values.set(Op.mode, "1");
    const manager = create(boiler);
    try {
      await manager.refresh();
      const start = boiler.operations.length;
      const first = manager.setTargetTemperature(56, "control");
      const second = manager.setTargetTemperature(59, "control");
      const refresh = manager.action(false);
      await Promise.all([first, second, refresh]);
      expect(boiler.operations.slice(start, start + 7)).toEqual([
        Op.mode,
        Op.setTarget,
        Op.target,
        Op.mode,
        Op.setTarget,
        Op.target,
        Op.errors,
      ]);
      expect(manager.telemetry.valid().target?.value).toBe(59);
      expect(boiler.maxWrites).toBe(1);
    } finally {
      await manager.stop();
    }
  });

  it("tears down a link lost while awaiting RSSI and backs off immediately", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const open = boiler.open.bind(boiler);
    vi.spyOn(boiler, "open").mockImplementation(async (...args) => ({
      ...(await open(...args)),
      readRssi: async () => {
        boiler.disconnect();
        return undefined;
      },
    }));
    const manager = create(boiler);
    try {
      await expect(manager.refresh()).rejects.toMatchObject({
        code: "disconnected",
      });
      expect(boiler.closeCount).toBe(1);
      expect(manager.telemetry.valid()).toEqual({});
      await expect(manager.refresh()).rejects.toMatchObject({
        code: "backoff",
      });
    } finally {
      await manager.stop();
    }
  });

  it("uses the committed ID if repair is cancelled while saving it", async () => {
    const boiler = new BoilerSimulator();
    const manager = create(boiler);
    const cancel = new AbortController();
    try {
      await expect(manager.refresh()).rejects.toMatchObject({
        code: "pin_required",
      });
      let finishSave!: () => void;
      const storing = new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      const save = vi.fn(() => storing);
      const repair = manager.repair(
        "ABC011",
        async () => "1234",
        save,
        cancel.signal,
      );
      await vi.waitFor(() => expect(save).toHaveBeenCalledOnce(), {
        timeout: 3000,
      });
      expect(boiler.active).toBe(true);
      cancel.abort();
      expect(boiler.active).toBe(false);
      finishSave();
      await expect(repair).rejects.toMatchObject({ code: "disconnected" });
      expect(boiler.active).toBe(false);
      await manager.refresh();
      expect(manager.available).toBe(true);
      expect(boiler.bonds.has("ABC011")).toBe(true);
    } finally {
      await manager.stop();
    }
  });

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

  it("checks mode and actual readback even with a fresh control target", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    boiler.values.set(Op.mode, "1");
    const manager = create(boiler);
    try {
      await manager.refresh();
      boiler.values.set(Op.mode, "3");
      await expect(
        manager.setTargetTemperature(59, "control"),
      ).rejects.toMatchObject({ code: "manual_mode_required" });
      expect(boiler.operations).not.toContain(Op.setTarget);
      boiler.values.set(Op.mode, "1");
      boiler.targetReadback = 58;
      await expect(
        manager.setTargetTemperature(59, "control"),
      ).rejects.toMatchObject({ code: "write_unconfirmed" });
      expect(manager.telemetry.valid().target?.value).toBe(58);
      const start = boiler.operations.length;
      await manager.setTargetTemperature(58, "control");
      expect(boiler.operations.slice(start)).toEqual([Op.mode, Op.target]);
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

  it("publishes fresh readings when a core status reply is missing and updates live RSSI", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const open = boiler.open.bind(boiler);
    const readRssi = vi.fn(async () => ({ value: -65, at: Date.now() }));
    vi.spyOn(boiler, "open").mockImplementation(async (...args) => ({
      ...(await open(...args)),
      readRssi,
    }));
    const manager = create(boiler);
    try {
      boiler.ignore.add(Op.target);
      await manager.refresh();
      expect(manager.available).toBe(true);
      expect(manager.telemetry.status()).toBe("partial");
      expect(manager.telemetry.valid()).toMatchObject({
        heating: { value: true },
        upper: { value: 60.2 },
      });
      expect(manager.telemetry.valid().target).toBeUndefined();
      expect(manager.diagnostics.rssi?.value).toBe(-65);
      readRssi.mockRejectedValueOnce(new Error("signal unavailable"));
      boiler.ignore.delete(Op.target);
      await manager.refresh();
      expect(readRssi).toHaveBeenCalledOnce();
      const now = performance.now.bind(performance);
      const time = vi
        .spyOn(performance, "now")
        .mockImplementation(() => now() + 31_000);
      await manager.refresh();
      expect(manager.telemetry.status()).toBe("fresh");
      expect(manager.diagnostics.rssiError).toBe("transport:rssi");
      expect(manager.diagnostics.rssi?.value).toBe(-65);
      time.mockImplementation(() => now() + 62_000);
      await manager.refresh();
      expect(manager.diagnostics.rssiError).toBeUndefined();
      expect(boiler.openCount).toBe(1);
    } finally {
      vi.restoreAllMocks();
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
      const opens = boiler.openCount;
      await manager.repair("ABC010", async () => "1234", save);
      expect(save).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(manager.telemetry.status()).toBe("fresh"), {
        timeout: 4000,
      });
      expect(boiler.openCount).toBe(opens + 1);
      expect(boiler.active).toBe(true);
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

  it("reconnects after an interrupted repair of a working link", async () => {
    const boiler = new BoilerSimulator();
    boiler.bonds.add("ABC010");
    const manager = create(boiler);
    try {
      await manager.refresh();
      const cancel = new AbortController();
      cancel.abort();
      await expect(
        manager.repair("ABC010", vi.fn(), vi.fn(), cancel.signal),
      ).rejects.toMatchObject({ code: "disconnected" });
      expect(manager.state).toBe("disconnected");
      await manager.refresh();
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
  it("wakes for the next displayed minute, hour or day on a disconnected link", () => {
    expect(nextAgeChange(undefined)).toBe(Infinity);
    expect(nextAgeChange(59_000)).toBe(1_000);
    expect(nextAgeChange(3_599_999)).toBe(1);
    expect(nextAgeChange(3_600_000)).toBe(3_600_000);
    expect(nextAgeChange(86_400_000 + 1_000)).toBe(86_399_000);
  });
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

it("terminates a silent but connected session after all core status replies time out", async () => {
  const boiler = new BoilerSimulator();
  boiler.bonds.add("ABC010");
  const manager = create(boiler);
  try {
    await manager.refresh();
    for (const op of [Op.errors, Op.mode, Op.target, Op.heating])
      boiler.ignore.add(op);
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
}, 25_000);
