import type Homey from "homey";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { FlowState } from "../src/flow-state";
import { duration, FlowRules, registerFlow, threshold } from "../src/flow";
import {
  capabilityValues,
  freshnessLabel,
  insightMetrics,
  modeLabel,
} from "../src/presentation";
import type { Measurements } from "../src/session";
import { Telemetry } from "../src/telemetry";

it("reuses device Flow arguments until the shared card changes", async () => {
  const getArgumentValues = vi.fn(async () => [] as Record<string, unknown>[]);
  const card = Object.assign(new EventEmitter(), { getArgumentValues });
  const homey = {
    flow: { getDeviceTriggerCard: () => card },
  } as unknown as Homey.Homey;
  const first = new FlowRules(homey, {} as Homey.Device, vi.fn());
  const second = new FlowRules(homey, {} as Homey.Device, vi.fn());
  expect(await first.read("heating_duration")).toEqual([]);
  expect(await second.read("heating_duration")).toEqual([]);
  expect(first.read("heating_duration")).toEqual([]);
  expect(getArgumentValues).toHaveBeenCalledTimes(2);
  expect(card.listenerCount("update")).toBe(1);

  getArgumentValues.mockResolvedValue([{ minutes: 45 }]);
  card.emit("update");
  expect(await first.read("heating_duration")).toEqual([{ minutes: 45 }]);
  expect(getArgumentValues).toHaveBeenCalledTimes(3);
  first.close();
  expect(first.read("heating_duration")).toBeUndefined();
  expect(await second.read("heating_duration")).toEqual([{ minutes: 45 }]);
});

it("releases a Flow projection on timeout and drops a late result for an old revision", async () => {
  vi.useFakeTimers();
  let resolve: (args: { minutes: number }[]) => void = () => {};
  const promise = new Promise<{ minutes: number }[]>((accept) => {
    resolve = accept;
  });
  const getArgumentValues = vi
    .fn(async () => [{ minutes: 45 }])
    .mockReturnValueOnce(promise);
  const card = Object.assign(new EventEmitter(), { getArgumentValues });
  const homey = {
    flow: { getDeviceTriggerCard: () => card },
  } as unknown as Homey.Homey;
  const report = vi.fn();
  const rules = new FlowRules(homey, {} as Homey.Device, report);
  try {
    const read = rules.read("heating_duration");
    card.emit("update");
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(read).resolves.toBeUndefined();
    expect(rules.read("heating_duration")).toBe(read);
    expect(getArgumentValues).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ code: "timeout" }),
    );
    resolve([{ minutes: 30 }]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await rules.read("heating_duration")).toEqual([{ minutes: 45 }]);
  } finally {
    rules.close();
    vi.useRealTimers();
  }
});

it("uses direction-specific hysteresis, resets on missing samples and suppresses duplicate rules", () => {
  const state = new FlowState();
  const rule = { sensor: "upper", limit: 60 } as const;
  const lowerRule = { sensor: "lower", limit: 50 } as const;
  const sample = (value: number) => ({
    upper: { value, at: 0 },
    lower: { value: 45, at: 0 },
  });
  const rising = (value: number) =>
    state.thresholds([rule, rule, lowerRule], sample(value), true);
  expect(rising(61)).toEqual([]);
  expect(rising(59.4)).toEqual([]);
  expect(rising(60.3)).toEqual([]);
  expect(rising(60.5)).toEqual([{ ...rule, value: 60.5 }]);
  expect(rising(60.1)).toEqual([]);
  expect(rising(61)).toEqual([]);
  expect(rising(59)).toEqual([]);
  expect(state.thresholds([rule], {}, true)).toEqual([]);
  expect(rising(62)).toEqual([]);
  expect(state.thresholds([rule], sample(62), false)).toEqual([]);
  expect(state.thresholds([rule], sample(59.5), false)).toEqual([
    { ...rule, value: 59.5 },
  ]);
});

it("fires once per continuous observed heating window and starts over after a sample gap", () => {
  const state = new FlowState();
  const rules = [{ minutes: 1 }, { minutes: 2 }];
  const heat = (at: number, value = true) =>
    state.heating(rules, { at, value }, 60_000);
  expect(heat(0)).toEqual([]);
  expect(heat(30_000)).toEqual([]);
  expect(heat(60_000)).toEqual([{ minutes: 1, elapsed: 1 }]);
  expect(heat(80_000)).toEqual([]);
  expect(heat(120_000)).toEqual([{ minutes: 2, elapsed: 2 }]);
  expect(heat(200_000)).toEqual([]);
  expect(heat(220_000, false)).toEqual([]);
  expect(state.heating(rules, undefined, 60_000)).toEqual([]);
  expect(heat(230_000)).toEqual([]);
});

it("maps independent probe readings, setpoint, fault and raw counter without zeros for unknown values", () => {
  const readings: Measurements = {
    upper: { value: 64, at: 100 },
    target: { value: 70, at: 100 },
    mode: { value: "holiday", at: 100 },
    energy: { value: 12.123, at: 100 },
    heating: { value: false, at: 100 },
    errors: { value: 514, at: 100 },
    holiday: { value: { startsIn: 0, duration: 3 }, at: 100 },
  };
  expect(capabilityValues(readings, (key) => key)).toMatchObject({
    "measure_temperature.upper": 64,
    "measure_temperature.lower": undefined,
    "measure_temperature.average": undefined,
    drazice_target: 70,
    drazice_energy: 12.123,
    drazice_holiday: true,
    drazice_holiday_start: 0,
    drazice_heating: false,
  });
  expect(insightMetrics(readings)).toContainEqual({
    key: "heating",
    value: false,
    at: 100,
    units: undefined,
  });
  expect(insightMetrics({})).toEqual([]);
  expect(modeLabel(25, (key) => key)).toBe("mode.unknown (25)");
  const complete = { ...readings, lower: { value: 40, at: 100 } };
  expect(
    capabilityValues(complete, (key) => key)["measure_temperature.average"],
  ).toBe(52);
});

it("formats the boiler clock from Monday to Sunday without changing the sample", () => {
  for (const [locale, monday, sunday] of [
    ["en", "Mon", "Sun"],
    ["cs", "Po", "Ne"],
  ] as const) {
    const { weekday } = JSON.parse(
      readFileSync(`locales/${locale}.json`, "utf8"),
    ) as {
      weekday: Record<string, string>;
    };
    const translate = (key: string) => weekday[key.slice("weekday.".length)]!;
    const start = { clock: { value: "0.08:05:07", at: 100 } };
    const end = { clock: { value: "6.23:59:59", at: 200 } };
    expect(capabilityValues(start, translate).drazice_clock).toBe(
      `${monday} 08:05:07`,
    );
    expect(capabilityValues(end, translate).drazice_clock).toBe(
      `${sunday} 23:59:59`,
    );
    expect(start.clock.value).toBe("0.08:05:07");
    const missing = capabilityValues({}, translate);
    expect(missing.drazice_clock).toBeUndefined();
    expect(missing.drazice_heating).toBeNull();
  }
});

it("shows the age of stale telemetry and keeps the incomplete state visible", () => {
  let now = 100_000;
  const telemetry = new Telemetry(60_000, () => now);
  const translations: Record<string, string> = {
    "freshness.waiting": "Waiting for telemetry",
    "freshness.partial": "Incomplete",
    "freshness.under_one_minute": "<1 min old",
    "freshness.minutes_old": "%n min old",
    "freshness.hours_old": "%n h old",
    "freshness.days_old": "%n d old",
  };
  const label = () => freshnessLabel(telemetry, (key) => translations[key]!);
  expect(label()).toBe("Waiting for telemetry");
  telemetry.accept({
    samples: { upper: { value: 55, at: now } },
    errors: [],
    invalid: [],
  });
  expect(label()).toBe("Incomplete · <1 min old");
  now += 5 * 60_000;
  expect(label()).toBe("5 min old");
  for (const [language, expected] of [
    ["de", "Vor 5 Min."],
    ["ko", "5분 전"],
    ["ar", "منذ 5 د"],
  ]) {
    const { freshness } = JSON.parse(
      readFileSync(`locales/${language}.json`, "utf8"),
    );
    expect(
      freshnessLabel(
        telemetry,
        (key) => freshness[key.slice("freshness.".length)],
      ),
    ).toBe(expected);
  }
  now += 55 * 60_000;
  expect(label()).toBe("1 h old");
  now += 23 * 60 * 60_000;
  expect(label()).toBe("1 d old");
});

it("uses only available measurements in conditions and sends actions through the device", async () => {
  const registered = new Map<
    string,
    (args: Record<string, unknown>, state?: Record<string, unknown>) => unknown
  >();
  const card = (id: string) => ({
    registerRunListener: (
      callback: (
        args: Record<string, unknown>,
        state?: Record<string, unknown>,
      ) => unknown,
    ) => registered.set(id, callback),
  });
  const homey = {
    flow: {
      getConditionCard: card,
      getActionCard: card,
      getDeviceTriggerCard: card,
    },
    __: (key: string) => key,
  } as unknown as Homey.Homey;
  registerFlow(homey);
  const request = vi.fn(async () => {});
  const setTargetTemperature = vi.fn(async () => {});
  const device = {
    live: () => ({
      upper: { value: 55 },
      mode: { value: "hdo" },
      heating: { value: false },
      errors: { value: 4 },
    }),
    available: () => true,
    fresh: () => false,
    request,
    setTargetTemperature,
  };
  expect(registered.get("is_heating")?.({ device })).toBe(false);
  expect(registered.get("has_error")?.({ device })).toBe(true);
  expect(registered.get("is_available")?.({ device })).toBe(true);
  expect(registered.get("is_fresh")?.({ device })).toBe(false);
  expect(registered.get("in_mode")?.({ device, mode: "hdo" })).toBe(true);
  expect(
    registered.get("is_temperature_above")?.({
      device,
      sensor: "upper",
      limit: 50,
    }),
  ).toBe(true);
  expect(() =>
    registered.get("is_temperature_below")?.({
      device,
      sensor: "lower",
      limit: 50,
    }),
  ).toThrow("error.no_reading");
  expect(
    registered.get("temperature_above")?.(
      { sensor: "upper", limit: 50 },
      { sensor: "lower", limit: 50 },
    ),
  ).toBe(false);
  expect(
    registered.get("heating_duration")?.({ minutes: 2 }, { minutes: 2 }),
  ).toBe(true);
  expect(registered.get("signal_low")?.({ limit: -80 }, { limit: -80 })).toBe(
    true,
  );
  await registered.get("refresh_telemetry")?.({ device });
  await registered.get("reconnect_ble")?.({ device });
  expect(request.mock.calls).toEqual([[false], [true]]);
  expect(
    await registered.get("set_target_temperature")?.({
      device,
      temperature: 61,
    }),
  ).toBe(true);
  expect(setTargetTemperature).toHaveBeenCalledWith(61);
  const setHeaterSetting = vi.fn(async () => {});
  expect(
    await registered.get("set_hdo_decoder")?.({
      device: { setHeaterSetting },
      state: "off",
    }),
  ).toBe(true);
  expect(setHeaterSetting).toHaveBeenCalledWith("hdo", { enabled: false });
  expect(threshold({ sensor: "upper", limit: Infinity })).toBeUndefined();
  expect(duration({ minutes: 0 })).toBeUndefined();
  expect(duration({ minutes: 10 })).toEqual({ minutes: 10 });
});
