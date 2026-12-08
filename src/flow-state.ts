import type { Measurements } from "./session";

export type Sensor = "upper" | "lower";
export type ThresholdRule = { sensor: Sensor; limit: number };
export type ThresholdMatch = ThresholdRule & { value: number };
export type DurationRule = { minutes: number };
export type DurationMatch = DurationRule & { elapsed: number };

export class FlowState {
  private edges = new Map<string, boolean>();
  private heatStarted?: number;
  private lastHeatSample?: number;
  private durations = new Set<number>();

  thresholds(
    rules: ThresholdRule[],
    measurements: Measurements,
    rising: boolean,
  ): ThresholdMatch[] {
    const matches: ThresholdMatch[] = [];
    const active = new Set<string>();
    const sign = rising ? 1 : -1;
    for (const rule of rules) {
      const key = `${rule.sensor}:${rule.limit}:${rising}`;
      if (active.has(key)) continue;
      active.add(key);
      const value = measurements[rule.sensor]?.value;
      if (value === undefined) {
        this.edges.delete(key);
        continue;
      }
      const offset = sign * (value - rule.limit);
      const armed = this.edges.get(key);
      if (offset >= 0.5) {
        if (armed) matches.push({ ...rule, value });
        this.edges.set(key, false);
      } else if (offset <= -0.5) {
        this.edges.set(key, true);
      }
    }
    for (const key of this.edges.keys()) {
      if (key.endsWith(`:${rising}`) && !active.has(key))
        this.edges.delete(key);
    }
    return matches;
  }

  heating(
    rules: DurationRule[],
    heating: Measurements["heating"],
    staleMs: number,
  ): DurationMatch[] {
    if (
      !heating?.value ||
      (this.lastHeatSample !== undefined &&
        heating.at - this.lastHeatSample >= staleMs)
    ) {
      this.heatStarted = undefined;
      this.durations.clear();
    }
    this.lastHeatSample = heating?.at;
    if (!heating?.value) return [];
    this.heatStarted ??= heating.at;
    const elapsed = (heating.at - this.heatStarted) / 60_000;
    const active = new Set(rules.map((rule) => rule.minutes));
    for (const minutes of this.durations)
      if (!active.has(minutes)) this.durations.delete(minutes);
    const matches: DurationMatch[] = [];
    for (const minutes of active) {
      if (elapsed >= minutes && !this.durations.has(minutes)) {
        this.durations.add(minutes);
        matches.push({ minutes, elapsed });
      }
    }
    return matches;
  }
}
