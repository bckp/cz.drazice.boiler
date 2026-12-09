import Homey from "homey";
import { randomUUID } from "node:crypto";
import { clientId } from "../../src/codec";
import { HomeyRadio, addressKey, type Candidate } from "../../src/homey-ble";
import { verify } from "../../src/manager";
import { asMonitorError, MonitorError } from "../../src/errors";
import { Pairing } from "../../src/pairing";
import type BoilerDevice from "./device";

type PairDevice = {
  name: string;
  data: { id: string };
  store: { ticket: string };
};
const TICKET_MS = 120_000;

class BoilerDriver extends Homey.Driver {
  radio!: HomeyRadio;
  private readonly claims = new Set<string>();
  private readonly tickets = new Map<
    string,
    { address: string; id: string; expires: number }
  >();

  async onInit(): Promise<void> {
    this.radio = new HomeyRadio(this.homey.ble);
  }

  private duplicate(address: string): boolean {
    this.expireTickets();
    return (
      this.claims.has(address) ||
      [...this.tickets.values()].some((ticket) => ticket.address === address) ||
      this.getDevices().some((device) => device.getData().id === address)
    );
  }

  private expireTickets(): void {
    const now = Date.now();
    for (const [key, value] of this.tickets)
      if (value.expires <= now) this.tickets.delete(key);
  }

  takeTicket(key: unknown, address: string): string | undefined {
    this.expireTickets();
    if (typeof key !== "string") return undefined;
    const ticket = this.tickets.get(key);
    if (ticket?.address !== address) return undefined;
    this.tickets.delete(key);
    return ticket.id;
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
    const pairing = new Pairing<PairDevice>();
    const localized = this.bind(session, pairing);
    const debug = this.homey.env?.DRAZICE_DEBUG === "1";
    let candidates = new Map<string, Candidate>();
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
            const id = clientId();
            await verify(
              this.radio.transport(candidate),
              id,
              pin,
              (error) => {
                if (debug) this.log("pair", error.code, error.detail);
              },
              signal,
              debug
                ? (stage, detail) => {
                    if (detail) this.log("pair", stage, detail);
                    else this.log("pair", stage);
                  }
                : undefined,
            );
            if (signal.aborted) throw new MonitorError("disconnected");
            const ticket = randomUUID();
            this.tickets.set(ticket, {
              address,
              id,
              expires: Date.now() + TICKET_MS,
            });
            if (debug) this.log("pair", "device_ready");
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
    const pairing = new Pairing<boolean>();
    const localized = this.bind(session, pairing);
    session.setHandler("pair_start", async () => {
      try {
        pairing.start(async (pin, signal) => {
          await device.repair(pin, signal);
          return true;
        });
      } catch (error) {
        throw localized(error);
      }
    });
  }
}
export = BoilerDriver;
