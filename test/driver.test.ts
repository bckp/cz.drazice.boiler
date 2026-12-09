import type Homey from "homey";
import { expect, it, vi } from "vitest";
import { Op } from "../src/codec";
import { BoilerSimulator } from "./boiler-simulator";

vi.mock("homey", () => ({ default: { Driver: class {} } }));

import BoilerDriver from "../drivers/smart-boiler/driver";

function pairingSession() {
  const handlers = new Map<string, (data?: unknown) => Promise<unknown>>();
  return {
    session: {
      setHandler: (
        key: string,
        handler: (data?: unknown) => Promise<unknown>,
      ) => handlers.set(key, handler),
    } as unknown as Homey.Driver.PairSession,
    send: async (event: string, data?: unknown) => handlers.get(event)?.(data),
  };
}

it.each([false, true])("pairs without probes (debug %s)", async (debug) => {
  const address = "112233aabbcc";
  const boiler = new BoilerSimulator();
  boiler.ignore.add(Op.upper);
  boiler.ignore.add(Op.lower);
  boiler.values.set(Op.heating, "invalid");
  const log = vi.fn();
  const driver = Object.assign(new BoilerDriver(), {
    homey: {
      __: (key: string) => key,
      env: debug ? { DRAZICE_DEBUG: "1" } : {},
    },
    getDevices: () => [],
    log,
    radio: {
      candidates: async () => [
        { address, label: "Lab", advertisedService: true },
      ],
      transport: () => boiler,
    },
  });
  const first = pairingSession();
  const duplicate = pairingSession();
  await Promise.all([
    driver.onPair(first.session),
    driver.onPair(duplicate.session),
  ]);
  expect(await first.send("scan")).toEqual([
    { id: address, name: "Lab", likely: true },
  ]);
  await duplicate.send("scan");
  await first.send("pair_start", address);
  await expect(duplicate.send("pair_start", address)).rejects.toThrow(
    "error.duplicate",
  );
  await vi.waitFor(async () =>
    expect(await first.send("pair_status")).toEqual({ state: "pin" }),
  );
  await first.send("pair_pin", "1234");
  await vi.waitFor(async () =>
    expect(await first.send("pair_status")).toMatchObject({ state: "done" }),
  );
  const state = (await first.send("pair_status")) as {
    result: { data: { id: string }; store: { ticket: string } };
  };
  expect(state.result).toEqual({
    name: "Lab",
    data: { id: address },
    store: { ticket: expect.any(String) },
  });
  expect(await duplicate.send("scan")).toEqual([]);
  expect(
    driver.takeTicket(state.result.store.ticket, "112233aabbcd"),
  ).toBeUndefined();
  expect(driver.takeTicket(state.result.store.ticket, address)).toBe(
    [...boiler.bonds][0],
  );
  expect(driver.takeTicket(state.result.store.ticket, address)).toBeUndefined();
  expect(boiler.active).toBe(false);
  expect(boiler.operations).not.toContain(Op.upper);
  expect(boiler.operations).not.toContain(Op.lower);
  if (!debug) {
    expect(log).not.toHaveBeenCalled();
    return;
  }
  expect(log.mock.calls).toEqual([
    ["pair", "ble_connect"],
    ["pair", "gatt_ready"],
    ["pair", "waiting_for_pin"],
    ["pair", "pin_submitted"],
    ["pair", "authenticated"],
    ...["errors", "mode", "target", "heating"].map((field) => [
      "pair",
      "read",
      expect.stringMatching(new RegExp(`^${field} write=\\d+ms reply=\\d+ms$`)),
    ]),
    ["pair", "telemetry", "errors,mode,target"],
    ["pair", "protocol", "heating:number_format"],
    ["pair", "device_ready"],
  ]);
});
