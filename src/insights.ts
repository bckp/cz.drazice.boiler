import type Homey from "homey";
import type { Metric, Translate } from "./presentation";

const HEARTBEAT_MS = 60_000;

export class History {
  private readonly logs = new Map<string, Homey.InsightsLog>();
  private readonly recorded = new Map<string, Metric>();

  constructor(
    private readonly homey: Homey.Homey,
    private readonly key: string,
    private readonly name: string,
    private readonly t: Translate,
  ) {}

  needsEntry(metric: Metric): boolean {
    const prior = this.recorded.get(metric.key);
    return (
      !prior ||
      (metric.at > prior.at &&
        (metric.value !== prior.value || metric.at - prior.at >= HEARTBEAT_MS))
    );
  }

  async add(metric: Metric, stillValid: () => boolean): Promise<void> {
    if (!this.needsEntry(metric)) return;
    let log = this.logs.get(metric.key);
    if (!log) {
      const id = this.id(metric.key);
      log = await this.homey.insights.getLog(id).catch(() =>
        this.homey.insights.createLog(id, {
          title: `${this.name} · ${this.t(`metric.${metric.key}`)}`,
          type: typeof metric.value === "boolean" ? "boolean" : "number",
          units: metric.units,
        }),
      );
      this.logs.set(metric.key, log);
    }
    if (!stillValid()) return;
    await log.createEntry(metric.value);
    this.recorded.set(metric.key, metric);
  }

  private id(metric: string): string {
    return `drazice${this.key}${metric.toLowerCase()}`;
  }

  async remove(): Promise<void> {
    const logs = (await this.homey.insights.getLogs()).filter((log) =>
      log.id.startsWith(this.id("")),
    );
    for (const result of await Promise.allSettled(
      logs.map((log) => this.homey.insights.deleteLog(log)),
    )) {
      if (result.status === "rejected") throw result.reason;
    }
  }
}
