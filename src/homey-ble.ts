import type Homey from "homey";
import { deadline, MonitorError } from "./errors";
import type { Link, Transport } from "./session";

const REQUEST_SERVICE = "1899";
const REQUEST_CHAR = "2b99";
const RESPONSE_SERVICE = "1898";
const RESPONSE_CHAR = "2b98";
const FIND_MS = 15_000;
const GATT_MS = 8_000;
const GATT_DISCOVERY_MS = 15_000;

type Advertisement = Awaited<ReturnType<Homey.Homey["ble"]["find"]>>;
type Peripheral = Awaited<ReturnType<Advertisement["connect"]>>;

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
export type Identity = { address: string };
export type Candidate = Identity & {
  label: string;
  advertisedService: boolean;
};

export class HomeyRadio {
  private readonly leased = new Set<string>();
  private scan?: Promise<Advertisement[]>;

  constructor(private readonly ble: Homey.Homey["ble"]) {}

  private discover(): Promise<Advertisement[]> {
    if (!this.scan) {
      const scan = this.ble.discover().finally(() => {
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

  transport(identity: Identity): Transport {
    return {
      open: async (onFrame, onLoss, signal) => {
        if (this.leased.has(identity.address)) throw new MonitorError("busy");
        this.leased.add(identity.address);
        let peripheral: Peripheral | undefined;
        let operation: Promise<unknown> = Promise.resolve();
        let closing: Promise<void> | undefined;
        let closed = false;
        let lost = false;
        const unexpectedLoss = () => {
          lost = true;
          if (!closed) onLoss();
        };
        const step = <T>(
          run: () => Promise<T>,
          label: string,
          ms = GATT_MS,
        ) => {
          if (closed || lost || signal.aborted)
            throw new MonitorError("disconnected");
          const raw = Promise.resolve()
            .then(run)
            .catch((error: unknown) => {
              if (error instanceof MonitorError) throw error;
              const code =
                typeof error === "object" && error !== null && "code" in error
                  ? error.code
                  : undefined;
              const timedOut =
                code === "BT_TIMEOUT" ||
                (error instanceof Error &&
                  /\b(?:BT[_ -]|Bluetooth )?timeout\b/i.test(error.message));
              throw new MonitorError(
                timedOut ? "timeout" : "transport",
                `${label}:sdk`,
              );
            });
          operation = raw;
          return deadline(raw, ms, label);
        };
        const close = () => {
          if (!closing) {
            closed = true;
            closing = operation
              .catch(() => {})
              .then(async () => {
                if (peripheral) {
                  peripheral.removeListener("disconnect", unexpectedLoss);
                  if (!lost) await peripheral.disconnect();
                }
              })
              .finally(() => this.leased.delete(identity.address));
          }
          return deadline(closing, GATT_MS, "disconnect");
        };

        try {
          // Discovery gives a current advertisement and supports a changed Homey
          // UUID while keeping the physical address pinned.
          const ads = await this.discover();
          const ad = ads.find(
            (result) =>
              result.connectable &&
              addressKey(result.address) === identity.address,
          );
          if (!ad) throw new MonitorError("not_found");
          const advertisedAt = Date.now();
          await step(async () => {
            peripheral = await ad.connect();
            peripheral.on("disconnect", unexpectedLoss);
            return peripheral;
          }, "connect");
          if (!peripheral) throw new MonitorError("disconnected");
          const connection = peripheral as Peripheral;
          const services = await step(
            () => connection.discoverAllServicesAndCharacteristics(),
            "gatt_discovery",
            GATT_DISCOVERY_MS,
          );
          const requestService = services.find(
            (service) => shortUuid(service.uuid) === REQUEST_SERVICE,
          );
          const responseService = services.find(
            (service) => shortUuid(service.uuid) === RESPONSE_SERVICE,
          );
          if (!requestService || !responseService)
            throw new MonitorError("gatt", "services");
          const request = requestService.characteristics.find(
            (characteristic) => shortUuid(characteristic.uuid) === REQUEST_CHAR,
          );
          const response = responseService.characteristics.find(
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
            "subscribe",
          );
          return {
            rssi:
              typeof ad.rssi === "number" && ad.rssi >= -127 && ad.rssi < 0
                ? { value: ad.rssi, at: advertisedAt }
                : undefined,
            gatt: services.map((service) => ({
              service: shortUuid(service.uuid),
              characteristics: service.characteristics.map((characteristic) =>
                shortUuid(characteristic.uuid),
              ),
            })),
            write: async (frame) => {
              await step(() => request.write(frame), "write");
            },
            close,
          } satisfies Link;
        } catch (error) {
          // The SDK cannot cancel in-flight work. Keep the lease until it
          // settles and clean up even a connection established after timeout.
          void close().catch(() => {});
          throw error;
        }
      },
    };
  }
}
