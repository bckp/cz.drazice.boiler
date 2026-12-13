import { randomUUID } from "node:crypto";
import Homey from "homey";
import { clientId } from "../../src/codec";
import { HomeyRadio, addressKey, type Candidate } from "../../src/homey-ble";
import {
  verify,
  type PairTrace,
  type VerifiedConnection,
} from "../../src/manager";
import { asMonitorError, MonitorError } from "../../src/errors";
import { Pairing } from "../../src/pairing";
import type BoilerDevice from "./device";

type PairDevice = {
  name: string;
  data: { id: string };
  store: { ticket: string };
};
const HANDOFF_MS = 60_000;
type PendingDevice = {
  ticket: string;
  uuid?: string;
  id: string;
  verified: VerifiedConnection;
  timer: ReturnType<Homey.Homey["setTimeout"]>;
};

class BoilerDriver extends Homey.Driver {
  radio!: HomeyRadio;
  private readonly claims = new Set<string>();
  private readonly pending = new Map<string, PendingDevice>();
  private stopped = false;
  private readonly shutdown = new AbortController();

  async onInit(): Promise<void> {
    this.radio = new HomeyRadio(this.homey.ble);
  }

  async onUninit(): Promise<void> {
    this.stopped = true;
    this.shutdown.abort();
    const pending = [...this.pending.values()];
    this.pending.clear();
    await Promise.all(
      pending.map(({ timer, verified }) => {
        this.homey.clearTimeout(timer);
        return verified.session.close().catch(this.reportPairError);
      }),
    );
  }

  takeTicket(ticket: unknown, address: string): PendingDevice | undefined {
    const pending = this.pending.get(address);
    if (!pending || pending.ticket !== ticket) return;
    this.pending.delete(address);
    this.homey.clearTimeout(pending.timer);
    return pending;
  }

  private duplicate(address: string): boolean {
    return (
      this.claims.has(address) ||
      this.pending.has(address) ||
      this.getDevices().some(
        (device) => addressKey(device.getData().id) === address,
      )
    );
  }

  private get debugLogging(): boolean {
    return this.homey.env?.DRAZICE_DEBUG === "1";
  }

  private readonly reportPairError = (error: unknown): void => {
    if (!this.debugLogging) return;
    const failure = asMonitorError(error);
    this.log(
      "pair",
      failure.code,
      ...[failure.detail, failure.sdkCode].filter(Boolean),
    );
  };

  private pairing<T>(session: Homey.Driver.PairSession): Pairing<T> {
    return new Pairing((status) => {
      // The device payload is fetched only when the view is ready to create it.
      const event = status.state === "done" ? { state: status.state } : status;
      void session.emit("pair_update", event).catch(() => {
        if (this.debugLogging) this.log("pair", "view_disconnected");
      });
    });
  }

  private trace<T>(pairing: Pairing<T>): PairTrace {
    return (stage, detail) => {
      if (stage === "authenticated") pairing.authenticated();
      if (!this.debugLogging) return;
      if (detail) this.log("pair", stage, detail);
      else this.log("pair", stage);
    };
  }

  private bind<T>(session: Homey.Driver.PairSession, pairing: Pairing<T>) {
    const localized = (error: unknown) =>
      new Error(this.homey.__(`error.${asMonitorError(error).code}`));
    session.setHandler("pair_status", async () => pairing.state);
    session.setHandler("pair_pin", async (pin: unknown) => {
      try {
        pairing.submit(pin);
      } catch (error) {
        throw localized(error);
      }
    });
    session.setHandler("disconnect", async () => pairing.cancel());
    return localized;
  }

  async onPair(session: Homey.Driver.PairSession): Promise<void> {
    const pairing = this.pairing<PairDevice>(session);
    const localized = this.bind(session, pairing);
    let candidates = new Map<string, Candidate>();
    const clientIds = new Map<string, string>();
    session.setHandler("scan", async () => {
      try {
        candidates = new Map(
          (await this.radio.candidates())
            .filter((candidate) => !this.duplicate(candidate.address))
            .map((candidate) => [candidate.address, candidate]),
        );
        return [...candidates.values()].map((candidate) => ({
          id: candidate.address,
          name: candidate.label || this.homey.__("pair.unnamed"),
          likely: candidate.advertisedService,
        }));
      } catch (error) {
        throw localized(error);
      }
    });
    session.setHandler("pair_start", async (data: unknown) => {
      const address = addressKey(data);
      const candidate = address && candidates.get(address);
      if (!address || !candidate)
        throw localized(new MonitorError("not_found"));
      try {
        if (this.duplicate(address)) throw new MonitorError("duplicate");
        pairing.start(async (pin, signal) => {
          this.claims.add(address);
          try {
            const id = clientIds.get(address) ?? clientId();
            clientIds.set(address, id);
            let uuid = candidate.uuid;
            const verified = await verify(
              this.radio.transport(candidate, (selected) => {
                uuid = selected;
              }),
              id,
              pin,
              this.reportPairError,
              AbortSignal.any([signal, this.shutdown.signal]),
              this.trace(pairing),
            );
            if (signal.aborted || this.stopped) {
              await verified.session.close().catch(this.reportPairError);
              throw new MonitorError("disconnected");
            }
            const ticket = randomUUID();
            const timer = this.homey.setTimeout(() => {
              const expired = this.takeTicket(ticket, address);
              if (!expired) return;
              if (this.debugLogging) this.log("pair", "handoff_expired");
              void expired.verified.session.close().catch(this.reportPairError);
            }, HANDOFF_MS);
            this.pending.set(address, { ticket, id, uuid, verified, timer });
            if (this.debugLogging) this.log("pair", "device_ready");
            return {
              name: candidate.label || this.homey.__("pair.default_name"),
              data: { id: address },
              store: { ticket },
            };
          } finally {
            this.claims.delete(address);
          }
        });
      } catch (error) {
        throw localized(error);
      }
    });
  }

  async onRepair(
    session: Homey.Driver.PairSession,
    device: BoilerDevice,
  ): Promise<void> {
    const pairing = this.pairing<boolean>(session);
    const localized = this.bind(session, pairing);
    session.setHandler("pair_start", async () => {
      try {
        pairing.start(async (pin, signal) => {
          await device.repair(
            pin,
            AbortSignal.any([signal, this.shutdown.signal]),
            this.trace(pairing),
          );
          return true;
        });
      } catch (error) {
        throw localized(error);
      }
    });
  }
}
export = BoilerDriver;
