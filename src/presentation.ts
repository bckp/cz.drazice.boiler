import { errorCodes, type Mode, type Field } from "./codec";
import type { Measurements } from "./session";
import type { Telemetry } from "./telemetry";

type DisplayValue = string | number | boolean | null | undefined;
export type Metric = {
  key: keyof typeof unitsByField | "holidayStart" | "holidayDuration" | "rssi";
  value: number | boolean;
  units?: string;
  at: number;
};
export type Translate = (key: string) => string;

const direct = {
  upper: "measure_temperature.upper",
  lower: "measure_temperature.lower",
  target: "drazice_target",
  hdo: "drazice_hdo",
  tariff: "drazice_tariff",
  energy: "drazice_energy",
  anode: "measure_voltage.anode",
  antiLegionella: "drazice_anti_legionella",
  volume: "drazice_volume",
} as const satisfies Partial<Record<Field, string>>;

export function modeLabel(mode: Mode | number, t: Translate): string {
  return typeof mode === "number"
    ? `${t("mode.unknown")} (${mode})`
    : t(`mode.${mode}`);
}

export function faultLabel(mask: number, t: Translate): string {
  return mask === 0
    ? t("fault.ok")
    : errorCodes(mask)
        .map((code) =>
          code.startsWith("Er")
            ? `${code} · ${t(`fault.${code}`)}`
            : `${t("fault.unknown")} (${code.slice(4)})`,
        )
        .join(", ");
}

export function averageTemperature(samples: Measurements): number | undefined {
  const { upper, lower } = samples;
  if (upper && lower) return Math.round((upper.value + lower.value) * 5) / 10;
}

// Keep the timer and the age shown on screen on the same boundaries.
export function nextAgeChange(ageMs: number | undefined): number {
  if (ageMs === undefined) return Infinity;
  const unit =
    ageMs < 3_600_000 ? 60_000 : ageMs < 86_400_000 ? 3_600_000 : 86_400_000;
  return unit - (ageMs % unit);
}

export function freshnessLabel(telemetry: Telemetry, t: Translate): string {
  const status = telemetry.status();
  if (status === "fresh" || status === "waiting")
    return t(`freshness.${status}`);
  const milliseconds = telemetry.ageMs;
  if (milliseconds === undefined) return t(`freshness.${status}`);
  const minutes = Math.floor(milliseconds / 60_000);
  let age: string;
  if (minutes === 0) age = t("freshness.under_one_minute");
  else {
    const unit = minutes < 60 ? "minutes" : minutes < 1440 ? "hours" : "days";
    const divisor = { minutes: 1, hours: 60, days: 1440 }[unit];
    age = t(`freshness.${unit}_old`).replace(
      "%n",
      String(Math.floor(minutes / divisor)),
    );
  }
  return status === "partial" ? `${t("freshness.partial")} · ${age}` : age;
}

export function capabilityValues(
  samples: Measurements,
  t: Translate,
): Record<string, DisplayValue> {
  const values: Record<string, DisplayValue> = {};
  for (const [field, id] of Object.entries(direct)) {
    const sample = samples[field as keyof typeof direct];
    values[id] = sample?.value;
  }
  const mode = samples.mode?.value;
  const clock = samples.clock?.value;
  return {
    ...values,
    "measure_temperature.average": averageTemperature(samples),
    drazice_heating: samples.heating?.value ?? null,
    drazice_clock:
      clock === undefined
        ? undefined
        : `${t(`weekday.${clock[0]}`)} ${clock.slice(2)}`,
    drazice_holiday:
      mode === undefined || typeof mode === "number"
        ? undefined
        : mode === "holiday",
    drazice_holiday_start: samples.holiday?.value.startsIn,
    drazice_holiday_duration: samples.holiday?.value.duration,
  };
}

const unitsByField = {
  upper: "°C",
  lower: "°C",
  target: "°C",
  programLow: "°C",
  programHigh: "°C",
  programTarget: "°C",
  energy: "kWh",
  anode: "V",
  volume: "L",
  heating: undefined,
  hdo: undefined,
  tariff: undefined,
  antiLegionella: undefined,
} as const;

export function insightMetrics(samples: Measurements): Metric[] {
  const result: Metric[] = [];
  for (const key of Object.keys(
    unitsByField,
  ) as (keyof typeof unitsByField)[]) {
    const sample = samples[key];
    if (sample) result.push({ key, units: unitsByField[key], ...sample });
  }
  if (samples.holiday) {
    const { at, value } = samples.holiday;
    result.push(
      { key: "holidayStart", value: value.startsIn, at },
      { key: "holidayDuration", value: value.duration, at },
    );
  }
  return result;
}
