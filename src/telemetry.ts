import { core, type Field } from "./codec";
import type { Collection, Measurements } from "./session";

type AveragePower = { watts: number; durationMs: number };
const MS_PER_HOUR = 3_600_000;

export class Telemetry {
  private readonly history: Measurements = {};
  private readonly invalid = new Set<Field>();
  private energyAverage?: AveragePower;
  lastSuccess?: number;

  constructor(
    public staleMs: number,
    private readonly now = Date.now,
  ) {}

  get ageMs(): number | undefined {
    let at = this.lastSuccess;
    if (at === undefined) {
      for (const field of core) {
        const sample = this.history[field];
        if (sample && (at === undefined || sample.at > at)) at = sample.at;
      }
    }
    return at === undefined ? undefined : Math.max(0, this.now() - at);
  }

  get averagePower(): AveragePower | undefined {
    if (this.reading("energy")) return this.energyAverage;
  }

  accept(collection: Collection): void {
    for (const field of collection.invalid) this.invalid.add(field);
    const energy = collection.samples.energy;
    if (energy) this.updateEnergyAverage(energy);
    for (const field of Object.keys(collection.samples) as Field[]) {
      const sample = collection.samples[field];
      if (sample && sample.at >= (this.history[field]?.at ?? 0))
        this.record(field, sample);
    }
    const coreTimes = core.map((field) => collection.samples[field]?.at);
    if (coreTimes.every((at) => at !== undefined))
      this.lastSuccess = Math.max(...coreTimes);
  }

  private updateEnergyAverage(
    energy: NonNullable<Measurements["energy"]>,
  ): void {
    const previous = this.history.energy;
    if (!previous || energy.at < previous.at) return;
    if (this.invalid.has("energy") || energy.value < previous.value) {
      this.energyAverage = undefined;
      return;
    }
    const durationMs = energy.at - previous.at;
    if (durationMs > 0) {
      const wattHours = Math.round((energy.value - previous.value) * 1000);
      this.energyAverage = {
        watts: Math.round((wattHours * MS_PER_HOUR) / durationMs),
        durationMs,
      };
    }
  }

  private record<K extends Field>(
    field: K,
    sample: NonNullable<Measurements[K]>,
  ): void {
    this.history[field] = sample;
    this.invalid.delete(field);
  }

  invalidate(): void {
    for (const field of Object.keys(this.history) as Field[])
      this.invalid.add(field);
  }

  valid(): Measurements {
    const result: Measurements = {};
    const now = this.now();
    for (const field of Object.keys(this.history) as Field[]) {
      this.copyIfFresh(field, result, now);
    }
    return result;
  }

  reading<K extends Field>(field: K, now = this.now()): Measurements[K] {
    const sample = this.history[field];
    if (
      sample &&
      !this.invalid.has(field) &&
      sample.at <= now &&
      now - sample.at < this.staleMs
    )
      return sample;
  }

  nextReadingChange(now: number): number {
    let next = Infinity;
    for (const field of Object.keys(this.history) as Field[]) {
      const sample = this.history[field];
      if (!sample || this.invalid.has(field)) continue;
      const change = sample.at > now ? sample.at : sample.at + this.staleMs;
      if (change > now) next = Math.min(next, change);
    }
    return next;
  }

  private copyIfFresh<K extends Field>(
    field: K,
    result: Measurements,
    now: number,
  ): void {
    const sample = this.reading(field, now);
    if (sample) result[field] = sample;
  }

  status(): "waiting" | "fresh" | "partial" | "stale" {
    const now = this.now();
    const count = core.filter((field) => this.reading(field, now)).length;
    if (count === core.length) return "fresh";
    if (count > 0) return "partial";
    return this.lastSuccess === undefined &&
      Object.keys(this.history).length === 0
      ? "waiting"
      : "stale";
  }
}

export function backoff(failures: number, random = Math.random): number {
  const base = Math.min(
    120_000,
    2_000 * 2 ** Math.min(Math.max(0, failures - 1), 6),
  );
  return Math.round(base * (0.75 + random() * 0.25));
}
