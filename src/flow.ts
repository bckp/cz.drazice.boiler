import type Homey from "homey";
import { modes, type Mode, type SettingName } from "./codec";
import { deadline, MonitorError } from "./errors";
import type { ThresholdRule, DurationRule } from "./flow-state";
import type BoilerDevice from "../drivers/smart-boiler/device";

type RuleId =
  "temperature_above" | "temperature_below" | "heating_duration" | "signal_low";
type RuleArgs = Record<string, unknown>[];
type RuleCard = {
  card: ReturnType<Homey.Homey["flow"]["getDeviceTriggerCard"]>;
  revision: number;
};
type RuleCache = {
  source: RuleCard;
  revision?: number;
  args?: RuleArgs;
  pending?: Promise<RuleArgs | undefined>;
  retryAt?: number;
};
const cardsByHomey = new WeakMap<Homey.Homey, Map<RuleId, RuleCard>>();
const RULE_READ_MS = 2_000;
const RULE_RETRY_MS = 5_000;

export class FlowRules {
  private readonly cache = new Map<RuleId, RuleCache>();
  private closed = false;

  constructor(
    private readonly homey: Homey.Homey,
    private readonly device: Homey.Device,
    private readonly report: (error: MonitorError) => void,
  ) {}

  read(id: RuleId): RuleArgs | Promise<RuleArgs | undefined> | undefined {
    if (this.closed) return;
    let entry = this.cache.get(id);
    if (!entry) {
      let cards = cardsByHomey.get(this.homey);
      if (!cards) {
        cards = new Map();
        cardsByHomey.set(this.homey, cards);
      }
      let source = cards.get(id);
      if (!source) {
        const card = this.homey.flow.getDeviceTriggerCard(id);
        const shared = { card, revision: 0 };
        card.on("update", () => {
          shared.revision++;
        });
        cards.set(id, shared);
        source = shared;
      }
      entry = { source };
      this.cache.set(id, entry);
    }
    const { source } = entry;
    if (entry.revision === source.revision) return entry.args;
    if (entry.pending) return entry.pending;
    if (Date.now() < (entry.retryAt ?? 0)) return;

    const cache = entry;
    const revision = source.revision;
    const raw = Promise.resolve().then(() =>
      source.card.getArgumentValues(this.device),
    );
    const response = deadline(raw, RULE_READ_MS, `flow_arguments_${id}`).then(
      (args: RuleArgs) => {
        if (this.closed || source.revision !== revision) return;
        cache.args = args;
        cache.revision = revision;
        return args;
      },
      (error: unknown) => {
        if (this.closed) return;
        cache.retryAt = Date.now() + RULE_RETRY_MS;
        this.report(
          error instanceof MonitorError
            ? error
            : new MonitorError("transport", `flow_arguments_${id}`),
        );
        return undefined;
      },
    );
    cache.pending = response;
    void Promise.allSettled([raw, response]).then(() => {
      cache.pending = undefined;
    });
    return response;
  }

  close(): void {
    this.closed = true;
    this.cache.clear();
  }
}

export function threshold(
  args: Record<string, unknown>,
): ThresholdRule | undefined {
  const { sensor, limit } = args;
  if (
    (sensor === "upper" || sensor === "lower") &&
    typeof limit === "number" &&
    Number.isFinite(limit) &&
    limit >= -40 &&
    limit <= 150
  )
    return { sensor, limit };
}
export function duration(
  args: Record<string, unknown>,
): DurationRule | undefined {
  if (
    typeof args.minutes === "number" &&
    Number.isFinite(args.minutes) &&
    args.minutes >= 1 &&
    args.minutes <= 1440
  )
    return { minutes: args.minutes };
}

export function registerFlow(homey: Homey.Homey): void {
  homey.flow
    .getDeviceTriggerCard("signal_low")
    .registerRunListener(
      (args: Record<string, unknown>, state: { limit: number }) =>
        args.limit === state.limit,
    );
  for (const id of ["temperature_above", "temperature_below"]) {
    homey.flow
      .getDeviceTriggerCard(id)
      .registerRunListener(
        (args: Record<string, unknown>, state: ThresholdRule) =>
          args.sensor === state.sensor && args.limit === state.limit,
      );
  }
  homey.flow
    .getDeviceTriggerCard("heating_duration")
    .registerRunListener(
      (args: Record<string, unknown>, state: DurationRule) =>
        args.minutes === state.minutes,
    );

  type Args = Record<string, unknown> & { device: BoilerDevice };
  const unavailable = () => new Error(homey.__("error.no_reading"));
  const requireValue = <T>(value: T | undefined): T => {
    if (value === undefined) throw unavailable();
    return value;
  };
  homey.flow
    .getConditionCard("is_heating")
    .registerRunListener(({ device }: Args) =>
      requireValue(device.live().heating?.value),
    );
  homey.flow
    .getConditionCard("has_error")
    .registerRunListener(
      ({ device }: Args) => requireValue(device.live().errors?.value) !== 0,
    );
  homey.flow
    .getConditionCard("is_available")
    .registerRunListener(({ device }: Args) => device.available());
  homey.flow
    .getConditionCard("is_fresh")
    .registerRunListener(({ device }: Args) => device.fresh());
  homey.flow
    .getConditionCard("in_mode")
    .registerRunListener(({ device, mode }: Args) => {
      const observed = requireValue(device.live().mode?.value);
      if (typeof observed === "number") throw unavailable();
      return modes.includes(mode as Mode) && mode === observed;
    });
  for (const [id, above] of [
    ["is_temperature_above", true],
    ["is_temperature_below", false],
  ] as const) {
    homey.flow.getConditionCard(id).registerRunListener((args: Args) => {
      const rule = threshold(args);
      if (!rule) throw unavailable();
      const value = requireValue(args.device.live()[rule.sensor]?.value);
      return above ? value > rule.limit : value < rule.limit;
    });
  }
  for (const [id, reconnect] of [
    ["refresh_telemetry", false],
    ["reconnect_ble", true],
  ] as const) {
    homey.flow
      .getActionCard(id)
      .registerRunListener(async ({ device }: Args) => {
        try {
          await device.request(reconnect);
          return true;
        } catch (error) {
          throw new Error(
            homey.__(
              `error.${error instanceof MonitorError ? error.code : "transport"}`,
            ),
            { cause: error },
          );
        }
      });
  }
  homey.flow
    .getActionCard("set_target_temperature")
    .registerRunListener(async ({ device, temperature }: Args) => {
      await device.setTargetTemperature(temperature);
      return true;
    });
  const actions = {
    set_operating_mode: "mode",
    set_hdo_decoder: "hdo",
    set_program_temperatures: "program",
    schedule_holiday: "holiday",
    cancel_holiday: "cancelHoliday",
    set_anti_legionella: "antiLegionella",
    reset_energy_counter: "resetEnergy",
  } satisfies Record<string, SettingName>;
  for (const [id, type] of Object.entries(actions)) {
    homey.flow
      .getActionCard(id)
      .registerRunListener(async ({ device, state, ...args }: Args) => {
        const enabled =
          state === "on" ? true : state === "off" ? false : undefined;
        await device.setHeaterSetting(type, { ...args, enabled });
        return true;
      });
  }
}
