import { expect, it, vi } from "vitest";
import type { Metric } from "../src/presentation";
import { BoilerSimulator } from "./boiler-simulator";
import { Op } from "../src/codec";
import { verify } from "../src/manager";

vi.mock("homey", () => ({ default: { Device: class {} } }));

import BoilerDevice from "../drivers/smart-boiler/device";

it("projects controls across BLE outages", { timeout: 20_000 }, async () => {
  const boiler = new BoilerSimulator();
  boiler.bonds.add("ABC010");
  boiler.values.set(Op.mode, "1");
  const open = boiler.open.bind(boiler);
  vi.spyOn(boiler, "open").mockImplementation(async (...args) => ({
    ...(await open(...args)),
    rssi: { value: -76, at: Date.now() - 90_000 },
  }));
  const targetCapability = "target_temperature.average";
  const targetOptions = { min: 40, max: 80, step: 1 };
  const modeCapability = "heater_operation_mode.drazice";
  const quickAction = "drazice_manual";
  const legacyButton = "button.manual_antifreeze";
  const configured = new Map<string, Record<string, unknown>>();
  const activityCapability = "thermostat_mode.average";
  const activityOptions = { uiComponent: null, setable: false };
  const powerOptions = { approximated: true };
  const modeOptions = {
    values: ["manual", "smart", "antifreeze", "program"].map((id) => ({
      id,
      title: { en: id },
    })),
  };
  const retired = [
    "target_temperature.upper",
    "measure_temperature.program_high",
    "alarm_generic",
    "drazice_diagnostic",
    "drazice_firmware",
    "drazice_board",
    "drazice_name",
    "drazice_model",
    "drazice_mode",
    "drazice_last_update",
  ];
  const installed = new Set([
    legacyButton,
    ...retired,
    "measure_temperature.upper",
    "measure_temperature.lower",
  ]);
  const settings: Record<string, unknown> = {};
  let setTarget: ((value: unknown) => Promise<void>) | undefined;
  let setMode: ((value: unknown) => Promise<void>) | undefined;
  let toggle: ((value: unknown) => Promise<void>) | undefined;
  let legacyPress: ((value: unknown) => Promise<void>) | undefined;
  const values = new Map<string, string | number | boolean | null>();
  const rejectOnce = new Set<string>();
  let holdState: (() => Promise<void>) | undefined;
  const events: string[] = [];
  const averageChanges: number[] = [];
  const entries: Metric["value"][] = [];
  const unavailable = vi.fn(async () => {});
  const available = vi.fn(async () => {});
  const device = Object.assign(new BoilerDevice(), {
    homey: {
      __: (key: string) => key,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      flow: {
        getDeviceTriggerCard: (id: string) => ({
          on: () => {},
          trigger: async (
            _device: BoilerDevice,
            tokens: { temperature?: number },
          ) => {
            events.push(id);
            if (id === "average_changed" && tokens.temperature !== undefined)
              averageChanges.push(tokens.temperature);
          },
          getArgumentValues: async () => [],
        }),
      },
      insights: {
        getLog: async () => ({
          createEntry: async (value: Metric["value"]) => {
            entries.push(value);
          },
        }),
      },
    },
    driver: {
      radio: { transport: () => boiler },
      takeTicket: vi.fn(),
      manifest: {
        capabilitiesOptions: {
          [targetCapability]: targetOptions,
          [modeCapability]: modeOptions,
          [quickAction]: { uiState: false },
          [activityCapability]: activityOptions,
          measure_power: powerOptions,
          "measure_temperature.upper": { preventInsights: false },
          "measure_temperature.lower": { preventInsights: false },
        },
      },
    },
    hasCapability: (id: string) => installed.has(id),
    addCapability: vi.fn(async (id: string) => {
      installed.add(id);
    }),
    removeCapability: vi.fn(async (id: string) => {
      installed.delete(id);
    }),
    getCapabilityOptions: (id: string) =>
      id.startsWith("measure_temperature.")
        ? { preventInsights: id.endsWith(".upper"), decimals: 1 }
        : (configured.get(id) ?? {}),
    setCapabilityOptions: vi.fn(
      async (id: string, options: Record<string, unknown>) => {
        configured.set(id, options);
      },
    ),
    registerCapabilityListener: (
      key: string,
      callback: (value: unknown) => Promise<void>,
    ) => {
      if (key === targetCapability) setTarget = callback;
      if (key === modeCapability) setMode = callback;
      if (key === quickAction) toggle = callback;
      if (key === legacyButton) legacyPress = callback;
    },
    getData: () => ({ id: "ab0000000001" }),
    getStoreValue: (key: string) =>
      key === "client_id" ? "ABC010" : undefined,
    getSettings: () => ({ ...settings }),
    setSettings: vi.fn(async (patch: Record<string, unknown>) => {
      Object.assign(settings, patch);
    }),
    getName: () => "Lab",
    getAvailable: () => true,
    error: vi.fn(),
    log: vi.fn(),
    getCapabilityValue: (key: string) => values.get(key),
    setCapabilityValue: async (
      key: string,
      value: string | number | boolean | null,
    ) => {
      if (key === "drazice_state") await holdState?.();
      if (rejectOnce.delete(key)) throw new Error("Transient Homey failure");
      values.set(key, value);
    },
    setUnavailable: unavailable,
    setAvailable: available,
  });
  try {
    await device.onInit();
    expect(device.log).not.toHaveBeenCalled();
    expect(device.setCapabilityOptions).not.toHaveBeenCalledWith(
      "measure_temperature.lower",
      expect.anything(),
    );
    expect(retired.every((id) => !installed.has(id))).toBe(true);
    expect(device.addCapability).toHaveBeenCalledWith(targetCapability);
    expect(device.addCapability).toHaveBeenCalledWith(modeCapability);
    expect(device.addCapability).toHaveBeenCalledWith(quickAction);
    expect(configured.get(quickAction)).toEqual({ uiState: false });
    expect(installed.has(legacyButton)).toBe(false);
    expect(legacyPress).toBeUndefined();
    expect(device.removeCapability).toHaveBeenCalledWith(legacyButton);
    expect(configured.get("drazice_heating")).toMatchObject({ uiState: true });
    expect(device.addCapability).toHaveBeenCalledWith(activityCapability);
    expect(device.addCapability).toHaveBeenCalledWith("measure_power");
    expect(device.setCapabilityOptions).toHaveBeenCalledWith(
      "measure_power",
      powerOptions,
    );
    expect(device.setCapabilityOptions).toHaveBeenCalledWith(
      activityCapability,
      activityOptions,
    );
    expect(device.setCapabilityOptions).toHaveBeenCalledWith(targetCapability, {
      ...targetOptions,
      setable: false,
    });
    expect(device.setCapabilityOptions).toHaveBeenCalledWith(
      modeCapability,
      modeOptions,
    );
    await device.request(false);
    await vi.waitFor(() =>
      expect(values.get("measure_temperature.upper")).toBe(60.2),
    );
    expect(device.live().lower?.value).toBe(32.5);
    expect(values.get("measure_temperature.average")).toBe(46.4);
    expect(averageChanges).toEqual([]);
    await vi.waitFor(() =>
      expect(settings.heater_model).toBe("OKHE 160 SMART"),
    );
    expect(settings.heater_fault).toBe("fault.ok");
    expect(settings.last_error).toBe("diagnostic.no_error");
    expect(settings.program_endpoints).toBe("diagnostic.hidden");
    await device.onSettings({ newSettings: { show_program_endpoints: true } });
    await vi.waitFor(() =>
      expect(settings.program_endpoints).toContain("60 °C"),
    );
    expect(entries).toContain(60.2);
    expect(values.get("drazice_rssi")).toBe(-76);
    expect(entries).not.toContain(-76);
    expect(values.get(targetCapability)).toBe(65);
    expect(configured.get(targetCapability)).toEqual({
      ...targetOptions,
      setable: true,
    });
    expect(values.get(modeCapability)).toBe("manual");
    expect(values.get(quickAction)).toBe(true);
    expect(values.get(activityCapability)).toBe("heat");
    expect(values.get("measure_power")).toBe(2_200);
    expect(settings.average_power).toBe("diagnostic.unavailable");
    if (!setTarget) throw new Error("Missing target capability listener");
    if (!setMode) throw new Error("Missing operating mode listener");
    if (!toggle) throw new Error("Missing quick action");
    const beforeInvalid = boiler.operations.length;
    for (let temperature = 5; temperature < 40; temperature++)
      await expect(setTarget(temperature)).rejects.toThrow(
        "error.temperature_range",
      );
    expect(boiler.operations).toHaveLength(beforeInvalid);
    await setTarget(62);
    await vi.waitFor(() => expect(values.get(targetCapability)).toBe(62));
    const beforeToggle = boiler.operations.length;
    await expect(toggle("false")).rejects.toThrow("error.invalid_setting");
    await toggle(true);
    expect(boiler.operations.slice(beforeToggle)).toEqual([Op.mode]);
    expect(boiler.values.get(Op.mode)).toBe("1");
    device.setCapabilityOptions.mockRejectedValueOnce(
      new Error("Transient options failure"),
    );
    await toggle(false);
    await vi.waitFor(
      () => {
        expect(values.get(modeCapability)).toBe("antifreeze");
        expect(values.get(quickAction)).toBe(false);
        expect(values.get(targetCapability)).toBeNull();
        expect(values.get("drazice_target")).toBe(62);
        expect(configured.get(targetCapability)).toMatchObject({
          ...targetOptions,
          setable: false,
        });
      },
      { timeout: 3000 },
    );
    const alreadyOff = boiler.operations.length;
    await toggle(false);
    expect(boiler.operations.slice(alreadyOff)).toEqual([Op.mode]);
    await expect(setTarget(5)).rejects.toThrow("error.temperature_range");
    await expect(setTarget(40)).rejects.toThrow("error.manual_mode_required");
    await toggle(true);
    await vi.waitFor(() => {
      expect(values.get(modeCapability)).toBe("manual");
      expect(values.get(quickAction)).toBe(true);
      expect(values.get(targetCapability)).toBe(62);
      expect(configured.get(targetCapability)).toMatchObject({
        min: 40,
        setable: true,
      });
    });
    expect(boiler.values.get(Op.mode)).toBe("2");
    expect(boiler.operations.slice(beforeToggle)).not.toContain(Op.setTarget);
    // A physical mode change since polling must win, including SMART HDO.
    for (const mode of ["3", "4", "6", "8"]) {
      boiler.values.set(Op.mode, mode);
      const start = boiler.operations.length;
      await expect(toggle(false)).rejects.toThrow("error.quick_action_mode");
      expect(boiler.operations.slice(start)).toEqual([Op.mode]);
      expect(boiler.values.get(Op.mode)).toBe(mode);
      expect(values.get(quickAction)).toBe(true);
    }
    await setMode("smart");
    await vi.waitFor(() => {
      expect(values.get(modeCapability)).toBe("smart");
      expect(values.get(targetCapability)).toBeNull();
      expect(configured.get(targetCapability)).toEqual({
        ...targetOptions,
        setable: false,
      });
    });
    expect(boiler.values.get(Op.mode)).toBe("4");
    const writes = boiler.operations.length;
    await expect(setMode("test")).rejects.toThrow("error.invalid_mode");
    expect(boiler.operations).toHaveLength(writes);
    boiler.reject.add(Op.setMode);
    await expect(setMode("program")).rejects.toThrow("error.rejected");
    expect(values.get(modeCapability)).toBe("smart");
    boiler.reject.delete(Op.setMode);
    await Promise.all([setMode("antifreeze"), setMode("manual")]);
    await vi.waitFor(() => {
      expect(values.get(modeCapability)).toBe("manual");
      expect(values.get(targetCapability)).toBe(62);
    });
    expect(boiler.values.get(Op.mode)).toBe("2");
    expect(boiler.maxWrites).toBe(1);

    boiler.values.set(Op.upper, "61.5");
    boiler.values.set(Op.heating, "0");
    await device.request(false);
    await vi.waitFor(() => {
      expect(averageChanges).toEqual([47]);
      expect(events).toContain("heating_stopped");
      expect(values.get(activityCapability)).toBe("off");
      expect(values.get("drazice_heating")).toBe(false);
      expect(values.get(quickAction)).toBe(true);
      expect(values.get("measure_power")).toBe(1);
    });
    expect(values.get(targetCapability)).toBe(62);
    await expect(
      device.onSettings({ newSettings: { standby_power_w: -1 } }),
    ).rejects.toThrow("error.power_settings");
    await device.onSettings({
      newSettings: { standby_power_w: 2.5, heating_power_w: 1950 },
    });
    await vi.waitFor(() => expect(values.get("measure_power")).toBe(2.5));

    boiler.reject.add(Op.lower);
    boiler.values.set(Op.upper, "62.1");
    boiler.values.set(Op.heating, "1");
    await vi.waitFor(() => device.request(false), { timeout: 2500 });
    await vi.waitFor(() =>
      expect(values.get("drazice_freshness")).toBe(
        "freshness.partial · freshness.under_one_minute",
      ),
    );
    expect(values.get("measure_temperature.upper")).toBe(62.1);
    expect(values.get("measure_temperature.lower")).toBe(32.5);
    expect(values.get("measure_temperature.average")).toBe(47);
    expect(values.has("drazice_last_update")).toBe(false);
    expect(device.live().lower).toBeUndefined();
    expect(device.error).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(events).toContain("heating_started");
      expect(values.get(activityCapability)).toBe("heat");
      expect(values.get("measure_power")).toBe(1_950);
    });

    await device.onSettings({ newSettings: { pause_monitoring: true } });
    await vi.waitFor(() =>
      expect(values.get("drazice_freshness")).toBe(
        "freshness.under_one_minute",
      ),
    );
    expect(values.get("measure_temperature.upper")).toBe(62.1);
    expect(values.get("measure_temperature.average")).toBe(47);
    expect(values.get(targetCapability)).toBe(62);
    expect(values.get(modeCapability)).toBe("manual");
    expect(values.get(activityCapability)).toBe("off");
    expect(values.get("drazice_heating")).toBeNull();
    expect(values.get("drazice_rssi")).toBeNull();
    expect(values.get("measure_power")).toBeNull();
    expect(settings.heater_model).toBe("OKHE 160 SMART");
    expect(unavailable).not.toHaveBeenCalled();
    expect(device.live()).toEqual({});
    const count = entries.length;
    await vi.waitFor(() => expect(events).toContain("telemetry_stale"));
    expect(entries).toHaveLength(count);

    await new Promise<void>((resolve) => setImmediate(resolve));
    const settingsReads = vi.spyOn(device, "getSettings");
    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    expect(settingsReads).not.toHaveBeenCalled();
    settingsReads.mockRestore();

    // Failed settings writes must respect projection backoff, even while
    // paused and with no other events to wake the device.
    device.setSettings.mockRejectedValueOnce(
      new Error("Transient settings failure"),
    );
    await device.onSettings({
      newSettings: { pause_monitoring: true, debug_logging: true },
    });
    await vi.waitFor(
      () =>
        expect(settings.communication_diagnostics).toContain(
          "diagnostic.failures",
        ),
      { timeout: 3000 },
    );

    // The target notification can arrive before the SDK reports link loss.
    // Retain the actual setting for display without reviving stale readings.
    vi.mocked(boiler.open).mockImplementationOnce(async (...args) => {
      const link = await open(...args);
      let written = false;
      return {
        ...link,
        async write(frame) {
          await link.write(frame);
          if (frame.readUInt16LE() === Op.setTarget) written = true;
          if (written && frame.readUInt16LE() === Op.target) {
            boiler.disconnect();
            throw new Error("SDK failed after notification");
          }
        },
      };
    });
    await device.onSettings({
      newSettings: { pause_monitoring: false, queue_controls: true },
    });
    await setTarget(59);
    await vi.waitFor(
      () => {
        expect(values.get(targetCapability)).toBe(59);
        expect(device.live()).toEqual({});
      },
      { timeout: 2000 },
    );
    await device.onSettings({ newSettings: { pause_monitoring: true } });
    expect(values.get(targetCapability)).toBe(59);

    boiler.reject.delete(Op.lower);
    boiler.values.set(Op.lower, "35.5");
    boiler.values.set(Op.mode, "6");
    boiler.values.set(Op.heating, "0");
    await device.onSettings({
      newSettings: { pause_monitoring: false, queue_controls: true },
    });
    await vi.waitFor(
      () => {
        expect(values.get("drazice_freshness")).toBe("freshness.fresh");
        expect(values.get("measure_temperature.average")).toBeCloseTo(48.8);
        expect(values.get(targetCapability)).toBeNull();
        expect(values.get(modeCapability)).toBe("program");
        expect(values.get(quickAction)).toBe(false);
        expect(configured.get(targetCapability)).toEqual({
          ...targetOptions,
          setable: false,
        });
      },
      // Reconnect includes up to two seconds of backoff, then the BLE reads.
      { timeout: 5000 },
    );
    expect(device.live().lower?.value).toBe(35.5);
    await expect(toggle(true)).rejects.toThrow("error.quick_action_mode");
    expect(boiler.values.get(Op.mode)).toBe("6");
    expect(averageChanges).toEqual([47]);
    boiler.disconnect();
    await expect(toggle(false)).rejects.toThrow("error.disconnected");
    await setMode("manual");
    await vi.waitFor(() =>
      expect(configured.get(targetCapability)).toMatchObject({
        min: 40,
        setable: true,
      }),
    );
    await setTarget(57);
    await vi.waitFor(() =>
      expect(values.get("drazice_state")).toContain(
        "link.pending · mode.manual · 57 °C",
      ),
    );
    expect(device.live()).toEqual({});
    // Simulate Homey showing the submitted controls while awaiting confirmation.
    values.set(modeCapability, "manual");
    values.set(targetCapability, 57);
    await setMode("smart");
    await vi.waitFor(() => {
      expect(values.get("drazice_state")).toContain(
        "link.pending · mode.smart",
      );
      expect(values.get(targetCapability)).toBeNull();
    });
    await setMode("manual");
    await vi.waitFor(() =>
      expect(values.get("drazice_state")).toContain("mode.manual"),
    );
    // Let the mode expire before a later target is submitted.
    const now = performance.now.bind(performance);
    const clock = vi
      .spyOn(performance, "now")
      .mockImplementation(() => now() + 300_001);
    try {
      await setTarget(58);
    } finally {
      clock.mockRestore();
    }
    await vi.waitFor(() => {
      expect(values.get("drazice_state")).toContain("link.pending · 58 °C");
      expect(values.get(modeCapability)).toBe("program");
    });
    await setMode("manual");
    await vi.waitFor(() =>
      expect(values.get("drazice_state")).toContain("mode.manual"),
    );
    values.set(modeCapability, "manual");
    values.set(targetCapability, 58);
    rejectOnce.add(modeCapability);
    rejectOnce.add(targetCapability);
    await device.onSettings({ newSettings: { pause_monitoring: true } });
    await vi.waitFor(
      () => {
        expect(rejectOnce.size).toBe(0);
        expect(values.get("drazice_state")).toBe("link.paused");
        expect(values.get(modeCapability)).toBe("program");
        expect(values.get(targetCapability)).toBeNull();
        expect(configured.get(targetCapability)).toMatchObject({
          setable: false,
        });
      },
      { timeout: 3000 },
    );

    // Queue and cancel behind an older blocked projection. Homey can show
    // the accepted choices before the pending status has been published.
    boiler.unavailable = true;
    for (const action of ["pause", "stop"]) {
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const writing = new Promise<void>((resolve) => {
        started = resolve;
      });
      holdState = () => {
        started();
        return blocked;
      };
      let stopping: Promise<void> | undefined;
      try {
        await device.onSettings({
          newSettings: { pause_monitoring: false, queue_controls: true },
        });
        await writing;
        await setMode("manual");
        await setTarget(59);
        values.set(modeCapability, "manual");
        values.set(targetCapability, 59);
        if (action === "pause")
          await device.onSettings({ newSettings: { pause_monitoring: true } });
        else stopping = device.onUninit();
      } finally {
        holdState = undefined;
        release();
      }
      await stopping;
      await vi.waitFor(() => {
        expect(values.get("drazice_state")).toBe(
          action === "pause" ? "link.paused" : "link.disconnected",
        );
        expect(values.get(modeCapability)).toBe("program");
        expect(values.get(targetCapability)).toBeNull();
        expect(configured.get(targetCapability)).toMatchObject({
          setable: false,
        });
      });
    }
  } finally {
    await device.onUninit();
  }
});

it.each([
  { savedMode: "antifreeze", stored: 5, min: 5, setable: false },
  { savedMode: "smart", stored: 62, min: 40, setable: true },
  { savedMode: "program", stored: 62, min: 40, setable: true },
  { savedMode: "antifreeze", stored: 62, min: 40, setable: false },
])(
  "clears the inactive target and restores the manual range when starting paused in $savedMode",
  async ({ savedMode, stored, min, setable }) => {
    const target = "target_temperature.average";
    const mode = "heater_operation_mode.drazice";
    const range = { min: 40, max: 80, step: 1, preventInsights: false };
    const values = new Map<string, unknown>([
      [target, stored],
      [mode, savedMode],
      ["drazice_target", 62],
    ]);
    const installed = new Set([target, mode]);
    const boiler = new BoilerSimulator();
    const updates: unknown[] = [];
    let rejectClear = savedMode === "smart";
    let rejectOptions = savedMode === "program";
    const device = Object.assign(new BoilerDevice(), {
      homey: {
        __: (key: string) => key,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
      },
      driver: {
        radio: { transport: () => boiler },
        manifest: { capabilitiesOptions: { [target]: range } },
      },
      getData: () => ({ id: "ab0000000001" }),
      getStoreValue: () => undefined,
      getName: () => "Lab",
      getSettings: () => ({ pause_monitoring: true }),
      setSettings: vi.fn(),
      getAvailable: () => true,
      hasCapability: (id: string) => installed.has(id),
      addCapability: vi.fn(),
      registerCapabilityListener: vi.fn(),
      getCapabilityOptions: (id: string) =>
        id === target ? { ...range, min, setable, preventInsights: true } : {},
      setCapabilityOptions: async (id: string, options: unknown) => {
        if (id === target && rejectOptions) {
          rejectOptions = false;
          throw new Error("Initial options failed");
        }
        if (id === target) updates.push(options);
      },
      getCapabilityValue: (id: string) => values.get(id),
      setCapabilityValue: async (id: string, value: unknown) => {
        if (id === target && rejectClear) {
          rejectClear = false;
          throw new Error("Initial clear failed");
        }
        if (id === target) updates.push(value);
        values.set(id, value);
      },
      log: vi.fn(),
      error: vi.fn(),
    });
    try {
      await device.onInit();
      await vi.waitFor(
        () => {
          expect(updates).toHaveLength(2);
          expect(updates).toContain(null);
          expect(updates).toContainEqual({ ...range, setable: false });
        },
        { timeout: 3000 },
      );
      expect(values.get("drazice_target")).toBe(62);
      expect(boiler.openCount).toBe(0);
      expect(device.error).not.toHaveBeenCalled();
    } finally {
      await device.onUninit();
    }
  },
);

it("marks devices with an invalid stored BLE address unavailable", async () => {
  const device = Object.assign(new BoilerDevice(), {
    homey: { __: (key: string) => key, env: { DRAZICE_DEBUG: "1" } },
    getData: () => ({ id: "000000000000" }),
    setUnavailable: vi.fn(async () => {}),
    error: vi.fn(),
  });
  await device.onInit();
  expect(device.setUnavailable).toHaveBeenCalledWith("error.identity");
  expect(device.error).toHaveBeenCalledWith(
    expect.objectContaining({ code: "identity", operation: "device_address" }),
  );
});

it.each([true, false])(
  "claims the session only after saving the paired identity (saved=%s)",
  async (saved) => {
    const boiler = new BoilerSimulator();
    const verified = await verify(
      boiler,
      "ABC010",
      async () => "1234",
      vi.fn(),
    );
    const takeTicket = vi.fn(() => ({ id: "ABC010", uuid: "sdk-1", verified }));
    const transport = vi.fn(() => boiler);
    const device = Object.assign(new BoilerDevice(), {
      homey: {
        __: String,
        setTimeout,
        clearTimeout,
        flow: {
          getDeviceTriggerCard: () => ({
            on: vi.fn(),
            getArgumentValues: async () => [],
            trigger: async () => {},
          }),
        },
        insights: { getLog: async () => ({ createEntry: async () => {} }) },
      },
      driver: { radio: { transport }, takeTicket, manifest: {} },
      getData: () => ({ id: "ab0000000001" }),
      getStoreValue: (key: string) =>
        key === "ticket" ? "one-use" : undefined,
      setStoreValue: vi.fn(async (key: string) => {
        if (!saved && key === "client_id") throw new Error("storage");
      }),
      unsetStoreValue: vi.fn(async () => {}),
      getName: () => "Lab",
      getSettings: () => ({}),
      setSettings: vi.fn(async () => {}),
      getAvailable: () => true,
      hasCapability: () => false,
      addCapability: vi.fn(),
      registerCapabilityListener: vi.fn(),
      getCapabilityOptions: () => ({}),
      setCapabilityOptions: vi.fn(),
      getCapabilityValue: () => undefined,
      setCapabilityValue: vi.fn(),
      log: vi.fn(),
      error: vi.fn(),
    });
    try {
      await device.onInit();
      expect(takeTicket).toHaveBeenCalledExactlyOnceWith(
        "one-use",
        "ab0000000001",
      );
      expect(device.unsetStoreValue).toHaveBeenCalledWith("ticket");
      expect(device.setStoreValue).toHaveBeenCalledWith("client_id", "ABC010");
      expect(device.setStoreValue).toHaveBeenCalledWith(
        "peripheral_uuid",
        "sdk-1",
      );
      expect(device.available()).toBe(saved);
      expect(device.live().target?.value).toBe(saved ? 65 : undefined);
      expect(boiler.active).toBe(saved);
      expect(boiler.openCount).toBe(1);
      expect(device.log).not.toHaveBeenCalled();
      expect(device.error).not.toHaveBeenCalled();
    } finally {
      await device.onUninit();
    }
    expect(boiler.closeCount).toBe(1);
  },
);
