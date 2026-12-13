import type Homey from "homey";
import { bleError, deadline, MonitorError } from "./errors";
import type { Link, Transport } from "./session";

const REQUEST_SERVICE = "1899";
const REQUEST_CHAR = "2b99";
const RESPONSE_SERVICE = "1898";
const RESPONSE_CHAR = "2b98";
const FIND_MS = 15_000;
const CONNECT_MS = 20_000;
const GATT_MS = 8_000;
const GATT_DISCOVERY_MS = 15_000;
const SERVICE_ATTEMPTS = 3;
const RSSI_MS = 2_000;

type Advertisement = Awaited<ReturnType<Homey.Homey["ble"]["find"]>>;
type Peripheral = Awaited<ReturnType<Advertisement["connect"]>>;

function signalStrength(value: unknown): number | undefined {
  const dbm = typeof value === "string" ? Number(value) : value;
  if (
    typeof dbm === "number" &&
    Number.isInteger(dbm) &&
    dbm >= -127 &&
    dbm < 0
  )
    return dbm;
}

function shortUuid(uuid: string): string {
  return uuid
    .toLowerCase()
    .replaceAll("-", "")
    .replace(/^0000([0-9a-f]{4})00001000800000805f9b34fb$/, "$1");
}
export function addressKey(address: unknown): string | undefined {
  if (typeof address !== "string") return undefined;
  const normalized = address.toLowerCase().replace(/[:-]/g, "");
  return /^[0-9a-f]{12}$/.test(normalized) && normalized !== "000000000000"
    ? normalized
    : undefined;
}
export type Identity = { address: string; uuid?: string };
export type Candidate = Identity & {
  label: string;
  advertisedService: boolean;
};

export class HomeyRadio {
  // null means active. A closing link exposes one shared, bounded wait.
  private readonly leases = new Map<string, Promise<void> | null>();
  private readonly lookups = new Map<string, Promise<Advertisement>>();
  private setupQueue = Promise.resolve();
  private scan?: Promise<Advertisement[]>;

  constructor(private readonly ble: Homey.Homey["ble"]) {}

  private discover(): Promise<Advertisement[]> {
    if (!this.scan) {
      const scan = this.ble
        .discover()
        .catch((error: unknown) => {
          throw bleError(error, "discover");
        })
        .finally(() => {
          this.scan = undefined;
        });
      // The SDK scan can outlive our deadline. Share its result even after timeout.
      this.scan = deadline(scan, FIND_MS, "discover");
    }
    return this.scan;
  }

  async candidates(): Promise<Candidate[]> {
    const candidates = new Map<string, Candidate>();
    for (const ad of await this.discover()) {
      const address = addressKey(ad.address);
      if (!address || !ad.connectable) continue;
      candidates.set(address, {
        address,
        uuid: ad.uuid,
        label: ad.localName ?? "",
        advertisedService: (ad.serviceUuids ?? []).some((uuid) => {
          const short = shortUuid(uuid);
          return short === REQUEST_SERVICE || short === RESPONSE_SERVICE;
        }),
      });
    }
    return [...candidates.values()].sort(
      (a, b) =>
        Number(b.advertisedService) - Number(a.advertisedService) ||
        a.address.localeCompare(b.address),
    );
  }

  private async advertisement(
    identity: Identity,
    signal: AbortSignal,
  ): Promise<Advertisement> {
    const { uuid } = identity;
    if (uuid) {
      // Keep at most one SDK lookup per UUID, even if it outlives our timeout.
      let lookup = this.lookups.get(uuid);
      if (!lookup) {
        const raw = Promise.resolve()
          .then(() => this.ble.find(uuid))
          .finally(() => this.lookups.delete(uuid));
        lookup = deadline(raw, FIND_MS, "find");
        this.lookups.set(uuid, lookup);
      }
      const known = await lookup.catch(() => undefined);
      if (known?.connectable && addressKey(known.address) === identity.address)
        return known;
    }
    if (signal.aborted) throw new MonitorError("disconnected");
    const ads = await this.discover();
    const ad = ads.find(
      (result) =>
        result.connectable && addressKey(result.address) === identity.address,
    );
    if (!ad) throw new MonitorError("not_found");
    return ad;
  }

  private async setup<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.setupQueue;
    let release!: () => void;
    const slot = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.setupQueue = previous.then(() => slot);
    try {
      await deadline(
        previous,
        CONNECT_MS + SERVICE_ATTEMPTS * GATT_DISCOVERY_MS,
        "ble_queue",
      );
      return await run();
    } finally {
      release();
    }
  }

  transport(identity: Identity, onUuid?: (uuid: string) => void): Transport {
    const transport = this.createTransport({ ...identity }, onUuid);
    return {
      open: async (onFrame, onLoss, signal, report) => {
        try {
          return await transport.open(onFrame, onLoss, signal, report);
        } catch (error) {
          if (
            !signal.aborted &&
            error instanceof MonitorError &&
            error.code === "timeout" &&
            error.detail?.startsWith("gatt_") &&
            error.detail !== "gatt_services:sdk" &&
            error.detail.endsWith(":sdk")
          ) {
            report?.(error);
            return transport.open(onFrame, onLoss, signal, report);
          }
          throw error;
        }
      },
    };
  }

  private createTransport(
    identity: Identity,
    onUuid?: (uuid: string) => void,
  ): Transport {
    return {
      open: async (onFrame, onLoss, signal, report) => {
        const cleaning = this.leases.get(identity.address);
        if (cleaning) await cleaning;
        if (signal.aborted) throw new MonitorError("disconnected");
        if (this.leases.has(identity.address)) throw new MonitorError("busy");
        this.leases.set(identity.address, null);
        let peripheral: Peripheral | undefined;
        let operation: Promise<unknown> = Promise.resolve();
        let closing: Promise<void> | undefined;
        let rssiRead: Promise<number> | undefined;
        let closed = false;
        let lost = false;
        let ready = false;
        const unexpectedLoss = () => {
          lost = true;
          if (!closed && ready) onLoss();
        };
        const step = <T>(
          run: () => Promise<T>,
          label: string,
          ms = GATT_MS,
        ) => {
          if (closed || lost || signal.aborted)
            throw new MonitorError("disconnected");
          const raw = Promise.resolve()
            .then(() => {
              if (signal.aborted || closed || lost)
                throw new MonitorError("disconnected");
              return run();
            })
            .catch((error: unknown) => {
              throw bleError(error, label);
            });
          operation = raw;
          return deadline(raw, ms, label);
        };
        const close = () => {
          if (!closing) {
            closed = true;
            const cleanup = Promise.allSettled([operation, rssiRead])
              .then(async () => {
                if (peripheral) {
                  peripheral.removeListener("disconnect", unexpectedLoss);
                  if (!lost) {
                    await peripheral.disconnect().catch((error: unknown) => {
                      throw bleError(error, "disconnect");
                    });
                  }
                }
              })
              .finally(() => {
                this.leases.delete(identity.address);
              });
            closing = deadline(cleanup, GATT_MS, "disconnect");
            // A hung SDK call must not accumulate one promise per reconnect.
            this.leases.set(
              identity.address,
              closing.catch(() => {}),
            );
          }
          return closing;
        };

        try {
          return await this.setup(async () => {
            if (signal.aborted) throw new MonitorError("disconnected");
            const ad = await this.advertisement(identity, signal);
            const advertisedAt = Date.now();
            await step(
              async () => {
                peripheral = await ad.connect();
                peripheral.on("disconnect", unexpectedLoss);
                return peripheral;
              },
              "connect",
              CONNECT_MS,
            );
            if (!peripheral) throw new MonitorError("disconnected");
            const connection = peripheral as Peripheral;
            // BlueZ may still be resolving services when the SDK stops waiting.
            // Only a settled SDK timeout is safe to retry on the same link.
            let services: Awaited<ReturnType<Peripheral["discoverServices"]>>;
            for (let attempt = 1; ; attempt++) {
              try {
                services = await step(
                  () => connection.discoverServices(),
                  "gatt_services",
                  GATT_DISCOVERY_MS,
                );
                break;
              } catch (error) {
                if (lost || signal.aborted)
                  throw new MonitorError("disconnected");
                if (
                  attempt >= SERVICE_ATTEMPTS ||
                  !(error instanceof MonitorError) ||
                  error.code !== "timeout" ||
                  error.detail !== "gatt_services:sdk"
                )
                  throw error;
                report?.(error);
              }
            }
            const requestService = services.find(
              (service) => shortUuid(service.uuid) === REQUEST_SERVICE,
            );
            const responseService = services.find(
              (service) => shortUuid(service.uuid) === RESPONSE_SERVICE,
            );
            if (!requestService || !responseService)
              throw new MonitorError("gatt", "services");
            const requests = await step(
              () => requestService.discoverCharacteristics(),
              "gatt_request",
              GATT_DISCOVERY_MS,
            );
            const responses = await step(
              () => responseService.discoverCharacteristics(),
              "gatt_response",
              GATT_DISCOVERY_MS,
            );
            const request = requests.find(
              (characteristic) =>
                shortUuid(characteristic.uuid) === REQUEST_CHAR,
            );
            const response = responses.find(
              (characteristic) =>
                shortUuid(characteristic.uuid) === RESPONSE_CHAR,
            );
            if (!request || !response)
              throw new MonitorError("gatt", "characteristics");
            await step(
              () =>
                response.subscribeToNotifications((frame) => {
                  if (!closed && !lost) onFrame(frame);
                }),
              "gatt_subscribe",
            );
            if (signal.aborted || lost) throw new MonitorError("disconnected");
            ready = true;
            identity.uuid = ad.uuid;
            onUuid?.(ad.uuid);
            const initialRssi =
              signalStrength(ad.rssi) ?? signalStrength(connection.rssi);
            return {
              rssi:
                initialRssi !== undefined
                  ? { value: initialRssi, at: advertisedAt }
                  : undefined,
              gatt: [
                {
                  service: REQUEST_SERVICE,
                  characteristics: requests.map((characteristic) =>
                    shortUuid(characteristic.uuid),
                  ),
                },
                {
                  service: RESPONSE_SERVICE,
                  characteristics: responses.map((characteristic) =>
                    shortUuid(characteristic.uuid),
                  ),
                },
              ],
              readRssi: async () => {
                if (closed || lost || signal.aborted) return;
                if (rssiRead) throw new MonitorError("busy", "rssi:pending");
                const before = connection.rssi;
                rssiRead = Promise.resolve()
                  .then(() => connection.updateRssi())
                  .finally(() => {
                    rssiRead = undefined;
                  });
                const result = await deadline(rssiRead, RSSI_MS, "rssi").catch(
                  (error: unknown) => {
                    throw bleError(error, "rssi");
                  },
                );
                if (closed || lost || signal.aborted) return;
                // An unchanged cached property does not prove a new measurement.
                const value =
                  signalStrength(result) ??
                  (connection.rssi !== before
                    ? signalStrength(connection.rssi)
                    : undefined);
                if (value === undefined)
                  throw new MonitorError("protocol", "rssi:invalid");
                return { value, at: Date.now() };
              },
              write: async (frame) => {
                await step(() => request.write(frame), "write");
              },
              close,
            } satisfies Link;
          });
        } catch (error) {
          if (
            error instanceof MonitorError &&
            (error.detail === "connect" || error.detail === "connect:sdk")
          )
            identity.uuid = undefined;
          // The SDK cannot cancel in-flight work. Keep the lease until it
          // settles and clean up even a connection established after timeout.
          void close().catch((failure: unknown) => {
            if (failure instanceof MonitorError) report?.(failure);
          });
          throw error;
        }
      },
    };
  }
}
