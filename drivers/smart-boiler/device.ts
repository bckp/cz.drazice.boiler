import Homey from "homey";
import {
  clientId,
  manualMode,
  operatingModeSelection,
  TARGET_MAX,
  TARGET_MIN,
  type SettingName,
} from "../../src/codec";
import {
  ConnectionManager,
  type Options,
  type LinkEvent,
  type PairTrace,
} from "../../src/manager";
import { FlowState } from "../../src/flow-state";
import { FlowRules, threshold, duration } from "../../src/flow";
import {
  averageTemperature,
  capabilityValues,
  faultLabel,
  freshnessLabel,
  insightMetrics,
  modeLabel,
} from "../../src/presentation";
import { History } from "../../src/insights";
import { addressKey } from "../../src/homey-ble";
import { asMonitorError, bleError, MonitorError } from "../../src/errors";
import { ProjectionUpdates } from "../../src/projection";
import type { Measurements } from "../../src/session";
import type BoilerDriver from "./driver";

const DEFAULT_POLL = 10;
const DEFAULT_STALE = 60;
const FRESHNESS_LABEL_MS = 60_000;
const DIAGNOSTIC_SETTINGS_MS = 60_000;
const TARGET_CONTROL = "target_temperature.average";
const AVERAGE_TEMPERATURE = "measure_temperature.average";
const MODE_CONTROL = "heater_operation_mode.drazice";
const QUICK_ACTION = "drazice_manual";
const LEGACY_BUTTON = "button.manual_antifreeze";
const THERMOSTAT_ACTIVITY = "thermostat_mode.average";
const POWER_ESTIMATE = "measure_power";
const DEFAULT_POWER = { heating: 2_200, standby: 1 };
const RETIRED_CAPABILITIES = [
  "target_temperature.upper",
  "measure_temperature.program_low",
  "measure_temperature.program_high",
  "measure_temperature.program_target",
  "alarm_generic",
  "drazice_errors",
  "drazice_diagnostic",
  "drazice_firmware",
  "drazice_board",
  "drazice_name",
  "drazice_model",
  "drazice_mode",
  "drazice_last_update",
];

function options(
  settings: Record<string, unknown>,
  timeZone: () => string,
): Options {
  const poll = Number(settings.poll_seconds ?? DEFAULT_POLL);
  const stale = Number(settings.stale_seconds ?? DEFAULT_STALE);
  const clockInterval = Number(settings.clock_sync_interval ?? "6");
  if (
    !Number.isInteger(poll) ||
    !Number.isInteger(stale) ||
    poll < 5 ||
    poll > 300 ||
    stale < Math.max(15, poll * 2) ||
    stale > 1800 ||
    ![1, 6, 24].includes(clockInterval)
  ) {
    throw new MonitorError("protocol", "settings_range");
  }
  return {
    pollMs: poll * 1000,
    staleMs: stale * 1000,
    paused: settings.pause_monitoring === true,
    clockTimeZone: settings.sync_clock === true ? timeZone : undefined,
    clockIntervalMs: clockInterval * 3_600_000,
  };
}

function powerOptions(
  settings: Record<string, unknown>,
): typeof DEFAULT_POWER | undefined {
  const heating = settings.heating_power_w ?? DEFAULT_POWER.heating;
  const standby = settings.standby_power_w ?? DEFAULT_POWER.standby;
  if (
    typeof heating === "number" &&
    Number.isFinite(heating) &&
    typeof standby === "number" &&
    Number.isFinite(standby) &&
    heating >= 1 &&
    heating <= 10_000 &&
    standby >= 0 &&
    standby <= 100 &&
    standby <= heating
  )
    return { heating, standby };
}

class BoilerDevice extends Homey.Device {
  private manager?: ConnectionManager;
  private history?: History;
  private rules?: FlowRules;
  private flows = new FlowState();
  private readonly updates = new ProjectionUpdates(
    () => this.enqueue(),
    (error) => this.report(error),
  );
  private previous: Measurements = {};
  private hadFresh = false;
  private lastFresh = false;
  private previousSignal?: { value: number; at: number };
  private signalAt?: number;
  private projection?: Promise<void>;
  private projectionDue = false;
  private projectionTimer?: ReturnType<typeof setTimeout>;
  private pendingEvents: (
    LinkEvent | "telemetry_stale" | "telemetry_restored"
  )[] = [];
  private stopped = false;
  private diagnostic = false;
  private diagnosticSettingsDue = 0;
  private showProgramEndpoints = false;
  private unavailableForProjection = false;
  private targetControl = false;
  private targetWritable?: boolean;
  private confirmedMode: string | null = null;
  private confirmedTarget: number | null = null;
  private hadPendingMode = false;
  private hadPendingTarget = false;
  private modeControl = false;
  private quickAction = false;
  private thermostatActivity = false;
  private powerCapability = false;
  private power = DEFAULT_POWER;
  private address?: string;
  private readonly t = (key: string) => this.homey.__(key);
  private readonly timeZone = () => this.homey.clock.getTimezone();

  private get debugLogging(): boolean {
    return this.diagnostic || this.homey.env?.DRAZICE_DEBUG === "1";
  }

  async onInit(): Promise<void> {
    const driver = this.driver as BoilerDriver;
    const address = addressKey(this.getData().id);
    if (!address) {
      this.report(new MonitorError("identity", "device_address"));
      await this.setUnavailable(this.t("error.identity"));
      return;
    }
    this.address = address;
    const settings = this.getSettings();
    this.diagnostic = settings.debug_logging === true;
    this.unavailableForProjection = !this.getAvailable();
    const storedId: unknown = this.getStoreValue("client_id");
    const id =
      typeof storedId === "string" && /^[A-F0-9]{6}$/.test(storedId)
        ? storedId
        : undefined;
    if (this.getStoreValue("ticket")) {
      await this.unsetStoreValue("ticket").catch(() =>
        this.report(new MonitorError("storage", "ticket_cleanup")),
      );
    }
    this.showProgramEndpoints = settings.show_program_endpoints === true;
    this.power = powerOptions(settings) ?? DEFAULT_POWER;
    let config: Options;
    try {
      config = options(settings, this.timeZone);
    } catch {
      this.report(new MonitorError("protocol", "settings_range"));
      config = options(
        { pause_monitoring: settings.pause_monitoring },
        this.timeZone,
      );
    }
    this.history = new History(this.homey, address, this.getName(), this.t);
    this.rules = new FlowRules(this.homey, this, (error) => this.report(error));
    const storedUuid: unknown = this.getStoreValue("peripheral_uuid");
    const identity = {
      address,
      uuid: typeof storedUuid === "string" ? storedUuid : undefined,
    };
    let uuidWrite = Promise.resolve();
    this.manager = new ConnectionManager(
      driver.radio.transport(identity, (uuid) => {
        uuidWrite = uuidWrite
          .then(async () => {
            if (this.stopped || identity.uuid === uuid) return;
            await this.setStoreValue("peripheral_uuid", uuid);
            identity.uuid = uuid;
          })
          .catch(() =>
            this.report(new MonitorError("storage", "peripheral_uuid")),
          );
      }),
      id,
      config,
      (event) => this.enqueue(event),
      (error) => this.report(error),
      undefined,
      this.homey,
    );
    await this.configureCapabilities(driver);
    if (id && this.debugLogging) this.log("pair", "device_initialized");
    this.enqueue();
    const verified = id ? driver.takeVerified(address, id) : undefined;
    if (this.manager.start(verified) && this.debugLogging)
      this.log("pair", "connection_reused");
  }

  private async configureCapabilities(driver: BoilerDriver): Promise<void> {
    try {
      if (!this.hasCapability(AVERAGE_TEMPERATURE))
        await this.addCapability(AVERAGE_TEMPERATURE);
      const expected =
        driver.manifest.capabilitiesOptions?.[AVERAGE_TEMPERATURE];
      const current: { decimals?: number } | undefined =
        this.getCapabilityOptions(AVERAGE_TEMPERATURE);
      if (expected && current?.decimals !== 1)
        await this.setCapabilityOptions(AVERAGE_TEMPERATURE, expected);
    } catch {
      this.report(new MonitorError("transport", "average_capability"));
    }
    try {
      if (!this.hasCapability(TARGET_CONTROL))
        await this.addCapability(TARGET_CONTROL);
      this.registerCapabilityListener(TARGET_CONTROL, (value: unknown) =>
        this.write((manager) => manager.setTargetTemperature(value, "control")),
      );
      this.targetControl = true;
      const savedMode: unknown = this.hasCapability(MODE_CONTROL)
        ? this.getCapabilityValue(MODE_CONTROL)
        : undefined;
      const stored: unknown = this.getCapabilityValue(TARGET_CONTROL);
      if (typeof savedMode === "string") this.confirmedMode = savedMode;
      if (
        typeof stored === "number" &&
        stored >= TARGET_MIN &&
        stored <= TARGET_MAX &&
        (!this.confirmedMode || this.confirmedMode === "manual")
      )
        this.confirmedTarget = stored;
      // Clear legacy frost targets and stale controls even when monitoring is paused.
      if (
        typeof stored === "number" &&
        (stored < TARGET_MIN ||
          (typeof savedMode === "string" && savedMode !== "manual"))
      ) {
        this.log("Clearing inactive thermostat target");
        const cleared = await this.updates.publish(
          `capability_${TARGET_CONTROL}`,
          () => this.setCapabilityValue(TARGET_CONTROL, null),
        );
        if (cleared) this.log("Inactive thermostat target cleared");
        else this.hadPendingTarget = true;
      }
      // Share the runtime publication keys so a late migration cannot race a
      // second update. Keep failures eligible for retry even while paused.
      const configured = await this.updates.publish("target_options", () =>
        this.configureTarget(savedMode === "manual"),
      );
      if (!configured) this.hadPendingTarget = true;
    } catch (error) {
      this.report(bleError(error, "target_capability"));
    }
    try {
      if (!this.hasCapability(MODE_CONTROL))
        await this.addCapability(MODE_CONTROL);
      const expected = driver.manifest.capabilitiesOptions?.[MODE_CONTROL];
      const current: { values?: unknown } | undefined =
        this.getCapabilityOptions(MODE_CONTROL);
      if (
        expected &&
        typeof expected === "object" &&
        "values" in expected &&
        JSON.stringify(current?.values) !== JSON.stringify(expected.values)
      )
        await this.setCapabilityOptions(MODE_CONTROL, expected);
      this.registerCapabilityListener(MODE_CONTROL, (mode: unknown) =>
        this.write((manager) =>
          manager.setHeaterSetting("mode", { mode }, "control"),
        ),
      );
      this.modeControl = true;
    } catch {
      this.report(new MonitorError("transport", "mode_capability"));
    }
    try {
      if (!this.hasCapability(THERMOSTAT_ACTIVITY))
        await this.addCapability(THERMOSTAT_ACTIVITY);
      const expected =
        driver.manifest.capabilitiesOptions?.[THERMOSTAT_ACTIVITY];
      const current:
        { uiComponent?: string | null; setable?: boolean } | undefined =
        this.getCapabilityOptions(THERMOSTAT_ACTIVITY);
      if (
        expected &&
        (current?.uiComponent !== null || current?.setable !== false)
      )
        await this.setCapabilityOptions(THERMOSTAT_ACTIVITY, expected);
      this.thermostatActivity = true;
    } catch {
      this.report(
        new MonitorError("transport", "thermostat_activity_capability"),
      );
    }
    try {
      const current: { uiState?: boolean } | undefined =
        this.getCapabilityOptions("drazice_heating");
      if (current?.uiState !== true)
        await this.setCapabilityOptions("drazice_heating", {
          ...current,
          uiState: true,
        });
    } catch {
      this.report(new MonitorError("transport", "heating_capability"));
    }
    try {
      if (!this.hasCapability(QUICK_ACTION)) {
        this.log("Adding quick action", QUICK_ACTION);
        await this.addCapability(QUICK_ACTION);
        this.log("Quick action added", QUICK_ACTION);
      }
      const expected = driver.manifest.capabilitiesOptions?.[QUICK_ACTION];
      const current: { uiState?: boolean } | undefined =
        this.getCapabilityOptions(QUICK_ACTION);
      if (expected && current?.uiState !== false)
        await this.setCapabilityOptions(QUICK_ACTION, expected);
      this.registerCapabilityListener(QUICK_ACTION, (value: unknown) =>
        this.write(async (manager) => {
          try {
            await manager.setManualEnabled(value);
          } catch (error) {
            const failure = asMonitorError(error);
            if (failure.code !== "quick_action_mode")
              this.report(
                new MonitorError(
                  failure.code,
                  `quick_action_${failure.detail ?? "mode"}`,
                  failure.sdkCode,
                ),
              );
            throw failure;
          }
        }),
      );
      this.quickAction = true;
    } catch (error) {
      this.report(bleError(error, "quick_action_capability"));
    }
    // Replace the development-only Press action after the switch is ready.
    // Never register the old blind toggle, even if removal needs a retry.
    if (this.quickAction && this.hasCapability(LEGACY_BUTTON)) {
      try {
        this.log("Removing legacy quick action", LEGACY_BUTTON);
        await this.removeCapability(LEGACY_BUTTON);
        this.log("Legacy quick action removed", LEGACY_BUTTON);
      } catch (error) {
        this.report(bleError(error, "remove_legacy_button"));
      }
    }
    try {
      if (!this.hasCapability(POWER_ESTIMATE))
        await this.addCapability(POWER_ESTIMATE);
      const expected = driver.manifest.capabilitiesOptions?.[POWER_ESTIMATE];
      const current: { approximated?: boolean } | undefined =
        this.getCapabilityOptions(POWER_ESTIMATE);
      if (expected && current?.approximated !== true)
        await this.setCapabilityOptions(POWER_ESTIMATE, expected);
      this.powerCapability = true;
    } catch {
      this.report(new MonitorError("transport", "power_capability"));
    }
    // Older pairings can retain per-device options from the previous manifest.
    for (const [id, options] of Object.entries(
      driver.manifest.capabilitiesOptions ?? {},
    )) {
      // configureTarget owns all thermostat options under one publication key.
      if (
        id === TARGET_CONTROL ||
        !options ||
        typeof options !== "object" ||
        !("preventInsights" in options) ||
        options.preventInsights !== false ||
        !this.hasCapability(id)
      )
        continue;
      try {
        const current: { preventInsights?: boolean } | undefined =
          this.getCapabilityOptions(id);
        if (current?.preventInsights !== true) continue;
        this.log("Enabling device Insights", id);
        await this.setCapabilityOptions(id, {
          ...current,
          preventInsights: false,
        });
        this.log("Device Insights enabled", id);
      } catch {
        this.report(new MonitorError("transport", `insights_options_${id}`));
      }
    }
    for (const id of RETIRED_CAPABILITIES) {
      if (id === "target_temperature.upper" && !this.targetControl) continue;
      if (!this.hasCapability(id)) continue;
      try {
        await this.removeCapability(id);
      } catch {
        this.report(new MonitorError("transport", `remove_${id}`));
      }
    }
  }

  private async configureTarget(writable: boolean): Promise<void> {
    if (this.targetWritable === writable) return;
    const expected = (this.driver as BoilerDriver).manifest
      .capabilitiesOptions?.[TARGET_CONTROL];
    if (!expected || typeof expected !== "object") return;
    const current:
      | {
          min?: number;
          max?: number;
          step?: number;
          setable?: boolean;
          preventInsights?: boolean;
          title?: unknown;
        }
      | undefined = this.getCapabilityOptions(TARGET_CONTROL);
    if (
      current?.min !== TARGET_MIN ||
      current.max !== TARGET_MAX ||
      current.step !== 1 ||
      (current.setable !== false) !== writable ||
      ("preventInsights" in expected &&
        expected.preventInsights === false &&
        current.preventInsights === true) ||
      ("title" in expected &&
        JSON.stringify(current.title) !== JSON.stringify(expected.title))
    ) {
      await this.setCapabilityOptions(TARGET_CONTROL, {
        ...expected,
        setable: writable,
      });
    }
    this.targetWritable = writable;
  }

  async onUninit(): Promise<void> {
    await this.shutdown(true);
  }

  private async shutdown(restoreControls: boolean): Promise<void> {
    this.stopped = true;
    clearTimeout(this.projectionTimer);
    this.rules?.close();
    try {
      await this.manager?.stop();
      await this.projection;
      if (restoreControls && (this.hadPendingMode || this.hadPendingTarget))
        await this.restoreControls();
    } finally {
      this.updates.close();
    }
  }

  private async restoreControls(): Promise<void> {
    if (this.manager) this.updateConfirmedControls(this.manager);
    // Homey may have stored the requested values before the BLE write. Avoid
    // treating canceled choices as confirmed controls on the next startup.
    const restore = async (id: string, value: string | number | null) => {
      if (this.getCapabilityValue(id) === value) return;
      const key = `capability_${id}`;
      this.updates.forget(key);
      await this.updates.publish(
        key,
        () => this.setCapabilityValue(id, value),
        false,
      );
    };
    if (this.modeControl && this.hadPendingMode)
      await restore(MODE_CONTROL, this.confirmedMode);
    if (this.targetControl) {
      this.updates.forget("target_options");
      await this.updates.publish(
        "target_options",
        () => this.configureTarget(this.confirmedMode === "manual"),
        false,
      );
      await restore(TARGET_CONTROL, this.confirmedTarget);
    }
    await restore("drazice_state", this.t("link.disconnected"));
    this.hadPendingMode = this.hadPendingTarget = false;
  }

  async onDeleted(): Promise<void> {
    await this.shutdown(false);
    await this.history
      ?.remove()
      .catch(() =>
        this.report(new MonitorError("transport", "insights_delete")),
      );
  }

  async onSettings({
    newSettings,
  }: {
    newSettings: Record<string, unknown>;
  }): Promise<void> {
    let config: Options;
    try {
      config = options(newSettings, this.timeZone);
    } catch {
      throw new Error(this.t("error.settings"));
    }
    const power = powerOptions(newSettings);
    if (!power) throw new Error(this.t("error.power_settings"));
    this.power = power;
    const diagnostic = newSettings.debug_logging === true;
    if (diagnostic !== this.diagnostic) this.diagnosticSettingsDue = 0;
    this.diagnostic = diagnostic;
    this.showProgramEndpoints = newSettings.show_program_endpoints === true;
    await this.manager?.configure(config);
    this.enqueue();
  }

  async repair(
    pin: () => Promise<string>,
    signal: AbortSignal,
    trace?: PairTrace,
  ): Promise<void> {
    if (!this.manager) throw new MonitorError("not_found");
    const stored: unknown = this.getStoreValue("client_id");
    const id =
      typeof stored === "string" && /^[A-F0-9]{6}$/.test(stored)
        ? stored
        : clientId();
    await this.manager.repair(
      id,
      pin,
      async () => {
        if (signal.aborted) throw new MonitorError("disconnected");
        try {
          await this.setStoreValue("client_id", id);
        } catch {
          throw new MonitorError("storage");
        }
      },
      signal,
      trace,
    );
  }

  live(): Measurements {
    return this.manager?.telemetry.valid() ?? {};
  }
  available(): boolean {
    return this.manager?.available ?? false;
  }
  fresh(): boolean {
    return this.manager?.telemetry.status() === "fresh";
  }
  async request(reconnect: boolean): Promise<void> {
    if (!this.manager) throw new MonitorError("not_found");
    await this.manager.action(reconnect);
  }

  async setTargetTemperature(value: unknown): Promise<void> {
    await this.write((manager) => manager.setTargetTemperature(value));
  }

  async setHeaterSetting(
    type: SettingName,
    args: Record<string, unknown>,
  ): Promise<void> {
    await this.write((manager) => manager.setHeaterSetting(type, args));
  }

  private async write(
    change: (manager: ConnectionManager) => Promise<void>,
  ): Promise<void> {
    try {
      if (!this.manager) throw new MonitorError("disconnected");
      await change(this.manager);
    } catch (error) {
      throw new Error(this.t(`error.${asMonitorError(error).code}`), {
        cause: error,
      });
    }
  }

  private report(error: MonitorError): void {
    if (!this.debugLogging) return;
    this.error({
      event: "boiler_monitor",
      code: error.code,
      operation: error.detail,
      ...(error.sdkCode && { sdkCode: error.sdkCode }),
    });
  }

  private enqueue(event?: LinkEvent): void {
    if (this.stopped) return;
    // Record pending controls synchronously. A slow Homey projection can
    // otherwise coalesce the queue and cancellation into one update.
    const modePending = this.manager?.pendingMode !== undefined;
    const targetPending = this.manager?.pendingTarget !== undefined;
    if (
      this.debugLogging &&
      (modePending || targetPending) &&
      !this.hadPendingMode &&
      !this.hadPendingTarget
    )
      this.log("Control queued for reconnect");
    this.hadPendingMode ||= modePending;
    this.hadPendingTarget ||= targetPending;
    if (event) this.pendingEvents.push(event);
    const fresh = this.fresh();
    if (!fresh && this.lastFresh) this.pendingEvents.push("telemetry_stale");
    if (fresh && !this.lastFresh && this.hadFresh)
      this.pendingEvents.push("telemetry_restored");
    this.lastFresh = fresh;
    this.hadFresh ||= fresh;
    this.planProjection(fresh);
    this.projectionDue = true;
    if (this.projection) return;
    this.projection = Promise.resolve()
      .then(async () => {
        while (this.projectionDue && !this.stopped) {
          this.projectionDue = false;
          this.updates.retryAt = Infinity;
          await this.project();
          this.updates.forget("homey_projection");
        }
      })
      .catch(() => this.updates.fail("homey_projection"))
      .finally(() => {
        this.projection = undefined;
        if (this.projectionDue) this.enqueue();
        else if (Number.isFinite(this.updates.retryAt))
          this.planProjection(this.fresh(), this.updates.retryAt);
      });
  }

  private planProjection(fresh: boolean, retryAt = Infinity): void {
    clearTimeout(this.projectionTimer);
    const manager = this.manager;
    if (!manager || this.stopped) return;
    const { telemetry, diagnostics } = manager;
    const now = Date.now();
    const age = fresh ? undefined : telemetry.ageMs;
    const signalExpiry =
      manager.available && diagnostics.rssi
        ? diagnostics.rssi.at + telemetry.staleMs
        : now;
    const delay = Math.min(
      telemetry.nextReadingChange(now) - now,
      signalExpiry > now ? signalExpiry - now : Infinity,
      age === undefined
        ? Infinity
        : FRESHNESS_LABEL_MS - (age % FRESHNESS_LABEL_MS),
      Math.max(0, retryAt - now),
    );
    if (Number.isFinite(delay))
      this.projectionTimer = setTimeout(() => this.enqueue(), delay);
  }

  private async trigger(
    id: string,
    tokens: Record<string, string | number> = {},
    state: Record<string, unknown> = {},
  ): Promise<void> {
    if (this.stopped) return;
    await this.updates.publish(
      `flow_${id}`,
      () =>
        this.homey.flow.getDeviceTriggerCard(id).trigger(this, tokens, state),
      false,
    );
  }

  private updateConfirmedControls(manager: ConnectionManager): void {
    const { mode, target } = manager.lastControls;
    if (!mode) return;
    this.confirmedMode = operatingModeSelection(mode.value) ?? null;
    if (!manualMode(mode.value)) this.confirmedTarget = null;
    else if (target)
      this.confirmedTarget =
        target.value >= TARGET_MIN && target.value <= TARGET_MAX
          ? target.value
          : null;
  }

  private async project(): Promise<void> {
    const manager = this.manager;
    if (!manager || !this.address) return;
    const samples = this.live();
    const { diagnostics, telemetry } = manager;
    const { rssi } = diagnostics;
    const signal =
      manager.available && rssi && Date.now() - rssi.at < telemetry.staleMs
        ? rssi
        : undefined;
    const diagnosticsEnabled = this.diagnostic;
    const diagnostic = diagnosticsEnabled
      ? [
          `${this.t("diagnostic.failures")} ${diagnostics.failures}`,
          `${this.t("diagnostic.losses")} ${diagnostics.losses}`,
          `${this.t("diagnostic.reconnects")} ${diagnostics.reconnects}`,
          manager.available && rssi
            ? `RSSI ${rssi.value} dBm (${Math.max(0, Math.floor((Date.now() - rssi.at) / 1000))} s)`
            : `RSSI ${this.t("diagnostic.unavailable")}`,
          diagnostics.rssiError ?? "",
          diagnostics.latencyMs === undefined
            ? ""
            : `${this.t("diagnostic.latency")} ${diagnostics.latencyMs} ms`,
          diagnostics.gatt.length
            ? `GATT ${diagnostics.gatt.map((item) => `${item.service} [${item.characteristics.join(", ")}]`).join(" · ")}`
            : "",
          `${this.t("diagnostic.parameters")} ${Object.keys(samples)
            .map((key) => this.t(`metric.${key}`))
            .join(", ")}`,
        ]
          .filter(Boolean)
          .join(" · ")
      : this.t("diagnostic.disabled");
    const heating = samples.heating?.value;
    const { pendingMode, pendingTarget } = manager;
    const pending = [
      pendingMode && this.t(`mode.${pendingMode}`),
      pendingTarget !== undefined && `${pendingTarget} °C`,
    ]
      .filter(Boolean)
      .join(" · ");
    const link = this.t(`link.${manager.state}`);
    const restoreMode = this.hadPendingMode && !pendingMode;
    const restoreTarget = this.hadPendingTarget && pendingTarget === undefined;
    if (this.debugLogging && !pending && (restoreMode || restoreTarget))
      this.log("Control queue cleared");
    this.hadPendingMode = pendingMode !== undefined;
    this.hadPendingTarget = pendingTarget !== undefined;
    this.updateConfirmedControls(manager);
    const hasMode = !!manager.lastControls.mode;
    let visibleTarget: number | null | undefined;
    if (
      this.targetControl &&
      (hasMode || pending || restoreMode || restoreTarget)
    ) {
      const manual = (pendingMode ?? this.confirmedMode) === "manual";
      if (!manual) visibleTarget = null;
      else if (pendingTarget === undefined)
        visibleTarget = this.confirmedTarget;
      const configured = await this.updates.publish("target_options", () =>
        this.configureTarget(manual),
      );
      if (!configured) {
        this.hadPendingTarget = true;
        visibleTarget = null;
      }
    }
    const values = {
      ...capabilityValues(samples, this.t),
      ...(this.quickAction && {
        [QUICK_ACTION]:
          this.confirmedMode === "manual"
            ? true
            : this.confirmedMode === "antifreeze"
              ? false
              : (heating ?? null),
      }),
      ...(this.targetControl && { [TARGET_CONTROL]: visibleTarget }),
      ...(this.modeControl && {
        [MODE_CONTROL]:
          !pendingMode && (hasMode || restoreMode)
            ? this.confirmedMode
            : undefined,
      }),
      ...(this.thermostatActivity && {
        // Homey otherwise infers heating from the temperature gap.
        [THERMOSTAT_ACTIVITY]: heating === true ? "heat" : "off",
      }),
      ...(this.powerCapability && {
        [POWER_ESTIMATE]:
          heating === undefined
            ? null
            : this.power[heating ? "heating" : "standby"],
      }),
      drazice_state: pending
        ? `${link} · ${this.t("link.pending")} · ${pending}`
        : link,
      drazice_freshness: freshnessLabel(telemetry, this.t),
      // Keep the last reading on this link. Only fresh samples feed history and Flow.
      drazice_rssi: manager.available ? (rssi?.value ?? null) : null,
    };
    const updates: Promise<boolean>[] = [];
    for (const [key, value] of Object.entries(values)) {
      const current: unknown =
        value === undefined ? undefined : this.getCapabilityValue(key);
      const operation = `capability_${key}`;
      if (
        value === undefined ||
        current === value ||
        (current === undefined && value === null)
      ) {
        this.updates.forget(operation);
        continue;
      }
      updates.push(
        this.updates
          .publish(operation, () => this.setCapabilityValue(key, value))
          .then((published) => {
            if (!published && key === MODE_CONTROL) this.hadPendingMode = true;
            if (!published && key === TARGET_CONTROL)
              this.hadPendingTarget = true;
            return !published && current !== null && current !== undefined;
          }),
      );
    }
    const blocked =
      updates.length > 0 && (await Promise.all(updates)).some(Boolean);
    if (blocked !== this.unavailableForProjection) {
      await this.updates.publish("capability_availability", async () => {
        if (blocked) await this.setUnavailable(this.t("error.no_reading"));
        else await this.setAvailable();
        this.unavailableForProjection = blocked;
      });
    } else this.updates.forget("capability_availability");
    await this.projectSettings(
      samples,
      diagnostics.lastError,
      diagnostic,
      diagnosticsEnabled,
    );

    for (const event of this.pendingEvents.splice(0)) {
      // Loss invalidates edge history even if reconnect completes before projection.
      if (event === "link_lost") {
        this.previous = {};
        this.flows = new FlowState();
      }
      await this.trigger(event);
    }
    await this.observe(this.live());

    const history = this.history;
    if (!history) return;
    const metrics = insightMetrics(this.live());
    if (signal) metrics.push({ key: "rssi", units: "dBm", ...signal });
    const entries: Promise<boolean>[] = [];
    for (const metric of metrics) {
      const operation = `insights_${metric.key}`;
      if (!history.needsEntry(metric)) {
        this.updates.forget(operation);
        continue;
      }
      entries.push(
        this.updates.publish(operation, () =>
          history.add(
            metric,
            () =>
              !this.stopped &&
              (metric.key === "rssi"
                ? this.available() &&
                  manager.diagnostics.rssi?.at === metric.at &&
                  Date.now() - metric.at < telemetry.staleMs
                : telemetry.reading(
                    metric.key === "holidayStart" ||
                      metric.key === "holidayDuration"
                      ? "holiday"
                      : metric.key,
                  )?.at === metric.at),
          ),
        ),
      );
    }
    if (entries.length) await Promise.all(entries);
  }

  private async projectSettings(
    samples: Measurements,
    lastError: string | undefined,
    diagnostic: string,
    diagnosticsEnabled: boolean,
  ): Promise<void> {
    const unavailable = this.t("diagnostic.unavailable");
    const display = (value?: number) =>
      value === undefined ? unavailable : `${value} °C`;
    const program = this.showProgramEndpoints
      ? [
          `${this.t("metric.programLow")}: ${display(samples.programLow?.value)}`,
          `${this.t("metric.programHigh")}: ${display(samples.programHigh?.value)}`,
          `${this.t("metric.programTarget")}: ${display(samples.programTarget?.value)}`,
        ].join(" · ")
      : this.t("diagnostic.hidden");
    const mask = samples.errors?.value;
    const current = this.getSettings();
    const average = this.manager?.telemetry.averagePower;
    const now = performance.now();
    const updateDiagnostics = now >= this.diagnosticSettingsDue;
    const patch = Object.fromEntries(
      Object.entries({
        program_endpoints: program,
        ...(samples.model && { heater_model: samples.model.value }),
        heater_fault:
          mask === undefined ? unavailable : faultLabel(mask, this.t),
        last_error: lastError ?? this.t("diagnostic.no_error"),
        ...(updateDiagnostics && {
          communication_diagnostics: diagnostic,
        }),
        ...((updateDiagnostics || !average) && {
          average_power: average
            ? `${average.watts} W · ${Math.round(average.durationMs / 1000)} s`
            : unavailable,
        }),
      }).filter(([key, value]) => current[key] !== value),
    );
    if (Object.keys(patch).length) {
      const published = await this.updates.publish("diagnostic_settings", () =>
        this.setSettings(patch),
      );
      if (!published) return;
    } else this.updates.forget("diagnostic_settings");
    // A failed publication must remain eligible for the projection retry.
    if (updateDiagnostics && this.diagnostic === diagnosticsEnabled)
      this.diagnosticSettingsDue = now + DIAGNOSTIC_SETTINGS_MS;
  }

  private async observe(samples: Measurements): Promise<void> {
    const isCurrent = (field: keyof Measurements) => {
      const expected = samples[field];
      return !!expected && this.manager?.telemetry.reading(field) === expected;
    };
    const previous = this.previous;
    this.previous = samples;
    const average = averageTemperature(samples);
    const previousAverage = averageTemperature(previous);
    if (
      average !== undefined &&
      previousAverage !== undefined &&
      average !== previousAverage &&
      isCurrent("upper") &&
      isCurrent("lower")
    ) {
      await this.trigger("average_changed", { temperature: average });
    }
    for (const sensor of ["upper", "lower"] as const) {
      const value = samples[sensor]?.value;
      if (
        value !== undefined &&
        previous[sensor] &&
        previous[sensor].value !== value &&
        isCurrent(sensor)
      ) {
        await this.trigger(`${sensor}_changed`, { temperature: value });
      }
    }
    const heating = samples.heating?.value;
    if (
      heating !== undefined &&
      previous.heating &&
      heating !== previous.heating.value &&
      isCurrent("heating")
    ) {
      await this.trigger(heating ? "heating_started" : "heating_stopped");
    }
    const mode = samples.mode?.value;
    if (
      mode !== undefined &&
      previous.mode &&
      mode !== previous.mode.value &&
      isCurrent("mode")
    ) {
      await this.trigger("mode_changed", { mode: modeLabel(mode, this.t) });
    }
    const mask = samples.errors?.value;
    if (
      mask !== undefined &&
      mask !== previous.errors?.value &&
      isCurrent("errors")
    ) {
      const errors = faultLabel(mask, this.t);
      if (mask !== 0) await this.trigger("error_reported", { errors });
      if (previous.errors) await this.trigger("error_changed", { errors });
    }

    const current = this.manager?.diagnostics.rssi;
    if (
      this.available() &&
      current &&
      this.signalAt !== current.at &&
      Date.now() - current.at < (this.manager?.telemetry.staleMs ?? 0)
    ) {
      this.signalAt = current.at;
      if (this.previousSignal) {
        for (const args of (await this.rules?.read("signal_low")) ?? []) {
          const limit = args.limit;
          if (
            typeof limit === "number" &&
            this.previousSignal.value >= limit &&
            current.value < limit
          ) {
            await this.trigger(
              "signal_low",
              { rssi: current.value },
              { limit },
            );
          }
        }
      }
      this.previousSignal = current;
    }

    const updated = (["upper", "lower", "heating"] as const).some(
      (field) => samples[field]?.at !== previous[field]?.at,
    );
    if (!updated) return;
    for (const [id, rising] of [
      ["temperature_above", true],
      ["temperature_below", false],
    ] as const) {
      const args = await this.rules?.read(id);
      if (!args) continue;
      const rules = args.map(threshold).filter((rule) => rule !== undefined);
      for (const match of this.flows.thresholds(rules, this.live(), rising)) {
        await this.trigger(id, { temperature: match.value }, match);
      }
    }
    const args = await this.rules?.read("heating_duration");
    if (!args) return;
    const rules = args.map(duration).filter((rule) => rule !== undefined);
    for (const match of this.flows.heating(
      rules,
      this.live().heating,
      this.manager?.telemetry.staleMs ?? 0,
    )) {
      await this.trigger("heating_duration", { minutes: match.elapsed }, match);
    }
  }
}
export = BoilerDevice;
