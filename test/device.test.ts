import { expect, it, vi } from "vitest";
import type { Metric } from "../src/presentation";
import { BoilerSimulator } from "./boiler-simulator";
import { Op } from "../src/codec";

vi.mock("homey", () => ({ default: { Device: class {} } }));

import BoilerDevice from "../drivers/smart-boiler/device";

it("keeps last displayed observations across missing samples and updates them when readings return", async () => {
  const boiler = new BoilerSimulator();
  boiler.bonds.add("ABC010");
  boiler.values.set(Op.mode, "1");
  const targetCapability = "target_temperature.average";
  const targetOptions = { min: 40, max: 80, step: 1 };
  const modeCapability = "heater_operation_mode.drazice";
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
  const installed = new Set(retired);
  const settings: Record<string, unknown> = {};
  let setTarget: ((value: unknown) => Promise<void>) | undefined;
  let setMode: ((value: unknown) => Promise<void>) | undefined;
  const values = new Map<string, string | number | boolean | null>();
  const events: string[] = [];
  const averageChanges: number[] = [];
  const entries: Metric["value"][] = [];
  const unavailable = vi.fn(async () => {});
  const available = vi.fn(async () => {});
  const device = Object.assign(new BoilerDevice(), {
    homey: {
      __: (key: string) => key,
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
      manifest: {
        capabilitiesOptions: {
          [targetCapability]: targetOptions,
          [modeCapability]: modeOptions,
          [activityCapability]: activityOptions,
          measure_power: powerOptions,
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
    getCapabilityOptions: () => ({}),
    setCapabilityOptions: vi.fn(async () => {}),
    registerCapabilityListener: (
      key: string,
      callback: (value: unknown) => Promise<void>,
    ) => {
      if (key === targetCapability) setTarget = callback;
      if (key === modeCapability) setMode = callback;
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
    getCapabilityValue: (key: string) => values.get(key),
    setCapabilityValue: async (
      key: string,
      value: string | number | boolean | null,
    ) => {
      values.set(key, value);
    },
    setUnavailable: unavailable,
    setAvailable: available,
  });
  try {
    await device.onInit();
    expect(retired.every((id) => !installed.has(id))).toBe(true);
    expect(device.addCapability).toHaveBeenCalledWith(targetCapability);
    expect(device.addCapability).toHaveBeenCalledWith(modeCapability);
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
    expect(device.setCapabilityOptions).toHaveBeenCalledWith(
      targetCapability,
      targetOptions,
    );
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
    expect(values.get(targetCapability)).toBe(65);
    expect(values.get(modeCapability)).toBe("manual");
    expect(values.get(activityCapability)).toBe("heat");
    expect(values.get("measure_power")).toBe(2_200);
    expect(settings.average_power).toBe("diagnostic.unavailable");
    if (!setTarget) throw new Error("Missing target capability listener");
    if (!setMode) throw new Error("Missing operating mode listener");
    await setTarget(62);
    await vi.waitFor(() => expect(values.get(targetCapability)).toBe(62));
    await setMode("smart");
    await vi.waitFor(() => {
      expect(values.get(modeCapability)).toBe("smart");
      expect(values.get(targetCapability)).toBeNull();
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

    boiler.reject.delete(Op.lower);
    boiler.values.set(Op.lower, "35.5");
    boiler.values.set(Op.mode, "6");
    await device.onSettings({ newSettings: { pause_monitoring: false } });
    await vi.waitFor(
      () => {
        expect(values.get("drazice_freshness")).toBe("freshness.fresh");
        expect(values.get("measure_temperature.average")).toBeCloseTo(48.8);
        expect(values.get(targetCapability)).toBeNull();
        expect(values.get(modeCapability)).toBe("program");
      },
      { timeout: 2500 },
    );
    expect(device.live().lower?.value).toBe(35.5);
    expect(averageChanges).toEqual([47]);
  } finally {
    await device.onUninit();
  }
});
