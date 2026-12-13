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
  const services = [
    {
      uuid: serviceUuid,
      discoverCharacteristics: vi.fn(async () => [{ uuid: "2B99", write }]),
    },
    {
      uuid: "1898",
      discoverCharacteristics: vi.fn(async () => [
        {
          uuid: "2b98",
          subscribeToNotifications: async (callback: typeof notify) => {
            notify = callback;
          },
        },
      ]),
    },
  ];
  const peripheral = Object.assign(new EventEmitter(), {
    disconnect: vi.fn(async () => {}),
    discoverServices: vi.fn(async () => services),
    rssi: -75,
    updateRssi: vi.fn(async (): Promise<unknown> => -68),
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
  const find = vi.fn(async (uuid: string) => {
    if (uuid === advert.uuid) return advert;
  });
  const radio = new HomeyRadio({
    discover,
    find,
  } as unknown as Homey.Homey["ble"]);
  return {
    radio,
    discover,
    find,
    services,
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

it("uses the peripheral's initial signal if discovery has none", async () => {
  const { radio, peripheral, advert } = mockRadio();
  Object.assign(advert, { rssi: null });
  peripheral.rssi = -73;
  const link = await radio
    .transport(identity)
    .open(vi.fn(), vi.fn(), new AbortController().signal);
  try {
    expect(link.rssi?.value).toBe(-73);
  } finally {
    await link.close();
  }
});

it("accepts numeric RSSI strings and changed peripheral values without refreshing cached RSSI", async () => {
  const { radio, peripheral, advert } = mockRadio();
  Object.assign(advert, { rssi: "-74" });
  const link = await radio
    .transport(identity)
    .open(vi.fn(), vi.fn(), new AbortController().signal);
  try {
    expect(link.rssi?.value).toBe(-74);
    peripheral.updateRssi.mockResolvedValueOnce("-69");
    expect((await link.readRssi?.())?.value).toBe(-69);
    peripheral.updateRssi.mockImplementationOnce(async () => {
      peripheral.rssi = -67;
    });
    expect((await link.readRssi?.())?.value).toBe(-67);
    for (const result of [undefined, null, 0, 127, -128, "unknown"]) {
      peripheral.updateRssi.mockResolvedValueOnce(result);
      await expect(link.readRssi?.()).rejects.toMatchObject({
        detail: "rssi:invalid",
      });
    }
  } finally {
    await link.close();
  }
});

it("normalizes and pins the physical address, with discovery and GATT checks", async () => {
  const {
    radio,
    discover,
    advert,
    find,
    services,
    peripheral,
    write,
    receive,
  } = mockRadio();
  expect(addressKey("11-22-33-AA-BB-CC")).toBe(address);
  expect(addressKey("000000000000")).toBeUndefined();
  expect(addressKey("invalid")).toBeUndefined();
  const candidates = await Promise.all([
    radio.candidates(),
    radio.candidates(),
  ]);
  expect(discover).toHaveBeenCalledOnce();
  expect(candidates[0]).toEqual([
    {
      address,
      uuid: "sdk-1",
      advertisedService: true,
      label: "Synthetic boiler",
    },
  ]);
  advert.uuid = "sdk-2";
  const frame = vi.fn();
  const loss = vi.fn();
  const remember = vi.fn();
  const transport = radio.transport(candidates[0]![0]!, remember);
  const open = () => transport.open(frame, loss, new AbortController().signal);
  const link = await open();
  expect(find).toHaveBeenCalledWith("sdk-1");
  expect(discover).toHaveBeenCalledTimes(2);
  expect(remember).toHaveBeenCalledWith("sdk-2");
  expect(peripheral.discoverServices).toHaveBeenCalledOnce();
  for (const service of services)
    expect(service.discoverCharacteristics).toHaveBeenCalledOnce();
  expect(link.rssi?.value).toBe(-75);
  expect(await link.readRssi?.()).toMatchObject({ value: -68 });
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
  expect(find).toHaveBeenLastCalledWith("sdk-2");
  await recovered.close();
  expect(peripheral.disconnect).toHaveBeenCalledOnce();
});

it("allows the reported late connection before beginning GATT setup", async () => {
  vi.useFakeTimers();
  const { radio, peripheral, advert } = mockRadio();
  advert.connect.mockImplementationOnce(
    () =>
      new Promise((resolve) => setTimeout(() => resolve(peripheral), 11_560)),
  );
  const opening = radio
    .transport(identity)
    .open(vi.fn(), vi.fn(), new AbortController().signal);
  void opening.catch(() => {});
  await vi.advanceTimersByTimeAsync(11_560);
  const link = await opening;
  expect(link.gatt).toHaveLength(2);
  await link.close();
});

it("keeps the same connection while BlueZ finishes service resolution", async () => {
  const { radio, peripheral, advert } = mockRadio();
  const report = vi.fn();
  peripheral.discoverServices
    .mockRejectedValueOnce(new Error("Timeout waiting for ServicesResolved"))
    .mockRejectedValueOnce(new Error("BT_TIMEOUT"));
  const link = await radio
    .transport(identity)
    .open(vi.fn(), vi.fn(), new AbortController().signal, report);
  expect(report).toHaveBeenCalledTimes(2);
  expect(peripheral.discoverServices).toHaveBeenCalledTimes(3);
  expect(advert.connect).toHaveBeenCalledOnce();
  expect(peripheral.disconnect).not.toHaveBeenCalled();
  await link.close();
  expect(peripheral.disconnect).toHaveBeenCalledOnce();
});

it("does not start another service discovery after losing the link", async () => {
  const { radio, peripheral, advert } = mockRadio();
  peripheral.discoverServices.mockImplementationOnce(async () => {
    peripheral.emit("disconnect");
    throw new Error("BT_TIMEOUT");
  });
  await expect(
    radio
      .transport(identity)
      .open(vi.fn(), vi.fn(), new AbortController().signal),
  ).rejects.toMatchObject({ code: "disconnected" });
  expect(peripheral.discoverServices).toHaveBeenCalledOnce();
  expect(advert.connect).toHaveBeenCalledOnce();
});

it("never retries a still pending discovery after the local deadline", async () => {
  vi.useFakeTimers();
  const { radio, peripheral, advert, services } = mockRadio();
  let resolveServices!: (value: typeof services) => void;
  peripheral.discoverServices.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveServices = resolve;
    }),
  );
  const failed = expect(
    radio
      .transport(identity)
      .open(vi.fn(), vi.fn(), new AbortController().signal),
  ).rejects.toMatchObject({ code: "timeout", detail: "gatt_services" });
  await vi.advanceTimersByTimeAsync(15_000);
  await failed;
  expect(peripheral.disconnect).not.toHaveBeenCalled();
  resolveServices(services);
  await vi.advanceTimersByTimeAsync(1);
  expect(peripheral.disconnect).toHaveBeenCalledOnce();
  expect(peripheral.discoverServices).toHaveBeenCalledOnce();
  expect(advert.connect).toHaveBeenCalledOnce();
});

it("reconnects once on characteristic timeout and bounds service retries per link", async () => {
  const { radio, peripheral, advert, services } = mockRadio();
  const report = vi.fn();
  services[1]!.discoverCharacteristics.mockRejectedValueOnce(
    Object.assign(new Error("details omitted"), { code: "BT_TIMEOUT" }),
  );
  const open = () =>
    radio
      .transport(identity)
      .open(vi.fn(), vi.fn(), new AbortController().signal, report);
  const link = await open();
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      code: "timeout",
      detail: "gatt_response:sdk",
      sdkCode: "BT_TIMEOUT",
    }),
  );
  expect(advert.connect).toHaveBeenCalledTimes(2);
  expect(peripheral.disconnect).toHaveBeenCalledOnce();
  await link.close();
  peripheral.discoverServices.mockClear();
  peripheral.discoverServices.mockRejectedValue(new Error("BT_TIMEOUT"));
  await expect(open()).rejects.toMatchObject({
    code: "timeout",
    detail: "gatt_services:sdk",
  });
  expect(advert.connect).toHaveBeenCalledTimes(3);
  expect(peripheral.discoverServices).toHaveBeenCalledTimes(3);
  await vi.waitFor(() =>
    expect(peripheral.disconnect).toHaveBeenCalledTimes(3),
  );
});

it("releases an incompatible peripheral without writing to it", async () => {
  const { radio, peripheral, write } = mockRadio();
  peripheral.discoverServices.mockResolvedValueOnce([]);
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
  await vi.advanceTimersByTimeAsync(20_001);
  await first;
  const retry = open();
  await vi.advanceTimersByTimeAsync(0);
  expect(advert.connect).toHaveBeenCalledOnce();
  connect(peripheral);
  await vi.advanceTimersByTimeAsync(0);
  expect(peripheral.disconnect).toHaveBeenCalledOnce();
  expect(advert.connect).toHaveBeenCalledTimes(2);
  expect(peripheral.discoverServices).toHaveBeenCalledOnce();
  await (await retry).close();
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

it("serializes GATT setup across boilers and releases the radio while links stay open", async () => {
  const first = mockRadio();
  const second = mockRadio();
  second.advert.address = "11:22:33:AA:BB:CD";
  first.discover.mockResolvedValue([first.advert, second.advert]);
  let connect: (value: typeof first.peripheral) => void = () => {};
  first.advert.connect.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        connect = resolve;
      }),
  );
  const open = (address: string) =>
    first.radio
      .transport({ address })
      .open(vi.fn(), vi.fn(), new AbortController().signal);
  const starting = open(address);
  const queued = open("112233aabbcd");
  await vi.waitFor(() => expect(first.advert.connect).toHaveBeenCalledOnce());
  expect(second.advert.connect).not.toHaveBeenCalled();
  connect(first.peripheral);
  const [firstLink, secondLink] = await Promise.all([starting, queued]);
  expect(first.peripheral.disconnect).not.toHaveBeenCalled();
  expect(second.advert.connect).toHaveBeenCalledOnce();
  await Promise.all([firstLink.close(), secondLink.close()]);
});

it("shares an unresolved UUID lookup and falls back to a scan without leaking retries", async () => {
  vi.useFakeTimers();
  const { radio, find, discover, advert } = mockRadio();
  let resolve!: (ad: typeof advert) => void;
  find.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const transport = radio.transport({ address, uuid: advert.uuid });
  const open = () =>
    transport.open(vi.fn(), vi.fn(), new AbortController().signal);
  const first = open();
  await vi.advanceTimersByTimeAsync(15_000);
  await (await first).close();
  await (await open()).close();
  expect(find).toHaveBeenCalledOnce();
  expect(discover).toHaveBeenCalledTimes(2);
  resolve(advert);
  await vi.advanceTimersByTimeAsync(0);
  await (await open()).close();
  expect(find).toHaveBeenCalledTimes(2);
  expect(discover).toHaveBeenCalledTimes(2);
});

it("never connects to a different address returned by the saved UUID", async () => {
  const { radio, find, advert, discover } = mockRadio();
  const connect = vi.fn();
  find.mockResolvedValueOnce({ ...advert, address: "112233aabbcd", connect });
  const link = await radio
    .transport({ ...identity, uuid: advert.uuid })
    .open(vi.fn(), vi.fn(), new AbortController().signal);
  expect(connect).not.toHaveBeenCalled();
  expect(discover).toHaveBeenCalledOnce();
  expect(advert.connect).toHaveBeenCalledOnce();
  await link.close();
});

it("holds the address until a late signal read finishes even after the cleanup deadline", async () => {
  vi.useFakeTimers();
  const { radio, peripheral, advert } = mockRadio();
  let resolve!: (value: number) => void;
  peripheral.updateRssi.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const transport = radio.transport(identity);
  const open = () =>
    transport.open(vi.fn(), vi.fn(), new AbortController().signal);
  const link = await open();
  const read = expect(link.readRssi?.()).rejects.toMatchObject({
    code: "timeout",
  });
  await vi.advanceTimersByTimeAsync(2_000);
  await read;
  const closing = expect(link.close()).rejects.toMatchObject({
    code: "timeout",
  });
  await vi.advanceTimersByTimeAsync(8_000);
  await closing;
  await expect(open()).rejects.toMatchObject({ code: "busy" });
  expect(advert.connect).toHaveBeenCalledOnce();
  resolve(-68);
  await vi.advanceTimersByTimeAsync(0);
  expect(peripheral.disconnect).toHaveBeenCalledOnce();
  await (await open()).close();
});
