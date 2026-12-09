import { EventEmitter } from "node:events";
import type Homey from "homey";
import { afterEach, expect, it, vi } from "vitest";
import { HomeyRadio, addressKey } from "../src/homey-ble";

const address = "112233aabbcc";
const identity = { address };
const serviceUuid = "00001899-0000-1000-8000-00805F9B34FB";

function mockRadio() {
  let notify: ((frame: Buffer) => void) | undefined;
  const write = vi.fn(async () => Buffer.alloc(0));
  const peripheral = Object.assign(new EventEmitter(), {
    disconnect: vi.fn(async () => {}),
    discoverServices: vi.fn(async () => {
      throw new Error("BT_TIMEOUT");
    }),
    discoverAllServicesAndCharacteristics: vi.fn(async () => [
      {
        uuid: serviceUuid,
        characteristics: [{ uuid: "2B99", write }],
      },
      {
        uuid: "1898",
        characteristics: [
          {
            uuid: "2b98",
            subscribeToNotifications: async (callback: typeof notify) => {
              notify = callback;
            },
          },
        ],
      },
    ]),
  });
  const advert = {
    address: "11:22:33:AA:BB:CC",
    connectable: true,
    rssi: -75,
    uuid: "sdk-1",
    localName: "Synthetic boiler",
    serviceUuids: [serviceUuid],
    connect: vi.fn(async () => peripheral),
  };
  const discover = vi.fn(async () => [advert]);
  const radio = new HomeyRadio({ discover } as unknown as Homey.Homey["ble"]);
  return {
    radio,
    discover,
    advert,
    peripheral,
    write,
    receive: (data: Buffer) => notify?.(data),
  };
}

afterEach(() => vi.useRealTimers());

it("shares the SDK scan deadline across attempts and resumes after the late scan completes", async () => {
  vi.useFakeTimers();
  const { radio, discover, advert } = mockRadio();
  let resolve: (ads: (typeof advert)[]) => void = () => {};
  const promise = new Promise<(typeof advert)[]>((accept) => {
    resolve = accept;
  });
  discover.mockReturnValueOnce(promise);
  const first = expect(radio.candidates()).rejects.toMatchObject({
    code: "timeout",
    detail: "discover",
  });
  await vi.advanceTimersByTimeAsync(14_000);
  const second = expect(radio.candidates()).rejects.toMatchObject({
    code: "timeout",
    detail: "discover",
  });
  await vi.advanceTimersByTimeAsync(1_000);
  await Promise.all([first, second]);
  await expect(radio.candidates()).rejects.toMatchObject({ code: "timeout" });
  expect(discover).toHaveBeenCalledOnce();

  resolve([advert]);
  await vi.advanceTimersByTimeAsync(0);
  await expect(radio.candidates()).resolves.toHaveLength(1);
  expect(discover).toHaveBeenCalledTimes(2);
});

it("normalizes and pins the physical address, with discovery and GATT checks", async () => {
  const { radio, discover, advert, peripheral, write, receive } = mockRadio();
  expect(addressKey("11-22-33-AA-BB-CC")).toBe(address);
  expect(addressKey("000000000000")).toBeUndefined();
  expect(addressKey("invalid")).toBeUndefined();
  const candidates = await Promise.all([
    radio.candidates(),
    radio.candidates(),
  ]);
  expect(discover).toHaveBeenCalledOnce();
  expect(candidates[0]).toEqual([
    { address, advertisedService: true, label: "Synthetic boiler" },
  ]);
  advert.uuid = "sdk-2";
  const frame = vi.fn();
  const loss = vi.fn();
  const transport = radio.transport(identity);
  const open = () => transport.open(frame, loss, new AbortController().signal);
  const link = await open();
  expect(
    peripheral.discoverAllServicesAndCharacteristics,
  ).toHaveBeenCalledOnce();
  expect(peripheral.discoverServices).not.toHaveBeenCalled();
  expect(link.rssi?.value).toBe(-75);
  expect(link.gatt).toContainEqual({
    service: "1899",
    characteristics: ["2b99"],
  });
  await expect(open()).rejects.toMatchObject({ code: "busy" });
  await link.write(Buffer.from("test"));
  expect(write).toHaveBeenCalledOnce();
  receive(Buffer.from("51"));
  expect(frame).toHaveBeenCalledOnce();
  peripheral.emit("disconnect");
  expect(loss).toHaveBeenCalledOnce();
  receive(Buffer.from("52"));
  expect(frame).toHaveBeenCalledOnce();
  await link.close();
  await expect(
    radio
      .transport({ address: "112233aabbcd" })
      .open(frame, loss, new AbortController().signal),
  ).rejects.toMatchObject({ code: "not_found" });
  const recovered = await open();
  await recovered.close();
  expect(peripheral.disconnect).toHaveBeenCalledOnce();
});

it("completes GATT setup when discovery takes ten seconds", async () => {
  vi.useFakeTimers();
  const { radio, peripheral } = mockRadio();
  const services = await peripheral.discoverAllServicesAndCharacteristics();
  peripheral.discoverAllServicesAndCharacteristics.mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(() => resolve(services), 10_000)),
  );
  const opening = radio
    .transport(identity)
    .open(vi.fn(), vi.fn(), new AbortController().signal);
  void opening.catch(() => {});
  await vi.advanceTimersByTimeAsync(10_000);
  const link = await opening;
  expect(link.gatt).toHaveLength(2);
  await link.close();
});

it("identifies a timeout returned by the Homey SDK during combined GATT discovery", async () => {
  const { radio, peripheral } = mockRadio();
  peripheral.discoverAllServicesAndCharacteristics.mockRejectedValueOnce(
    new Error("BT_TIMEOUT"),
  );
  await expect(
    radio
      .transport(identity)
      .open(vi.fn(), vi.fn(), new AbortController().signal),
  ).rejects.toMatchObject({ code: "timeout", detail: "gatt_discovery:sdk" });
  await vi.waitFor(() => expect(peripheral.disconnect).toHaveBeenCalledOnce());
});

it("releases an incompatible peripheral without writing to it", async () => {
  const { radio, peripheral, write } = mockRadio();
  peripheral.discoverAllServicesAndCharacteristics.mockResolvedValueOnce([]);
  const transport = radio.transport(identity);
  await expect(
    transport.open(vi.fn(), vi.fn(), new AbortController().signal),
  ).rejects.toMatchObject({ code: "gatt", detail: "services" });
  await vi.waitFor(() => expect(peripheral.disconnect).toHaveBeenCalledOnce());
  expect(write).not.toHaveBeenCalled();
});

it("holds the lease on an uncancellable connect timeout and tears down a late connection", async () => {
  vi.useFakeTimers();
  const { radio, advert, peripheral } = mockRadio();
  let connect: (value: typeof peripheral) => void = () => {};
  advert.connect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        connect = resolve;
      }),
  );
  const transport = radio.transport(identity);
  const open = () =>
    transport.open(vi.fn(), vi.fn(), new AbortController().signal);
  const first = expect(open()).rejects.toMatchObject({
    code: "timeout",
    detail: "connect",
  });
  await vi.advanceTimersByTimeAsync(8_001);
  await first;
  await expect(open()).rejects.toMatchObject({ code: "busy" });
  connect(peripheral);
  await vi.advanceTimersByTimeAsync(0);
  expect(peripheral.disconnect).toHaveBeenCalledOnce();
  expect(
    peripheral.discoverAllServicesAndCharacteristics,
  ).not.toHaveBeenCalled();
  await (await open()).close();
});

it("does not connect if cancelled during discovery", async () => {
  const { radio, discover, advert } = mockRadio();
  let scanned: (value: (typeof advert)[]) => void = () => {};
  discover.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        scanned = resolve;
      }),
  );
  const cancel = new AbortController();
  const pending = radio
    .transport(identity)
    .open(vi.fn(), vi.fn(), cancel.signal);
  cancel.abort();
  scanned([advert]);
  await expect(pending).rejects.toMatchObject({ code: "disconnected" });
  expect(advert.connect).not.toHaveBeenCalled();
});
