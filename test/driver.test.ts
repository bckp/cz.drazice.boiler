import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type Homey from "homey";
import { expect, it, vi } from "vitest";
import { Op } from "../src/codec";
import { ConnectionManager } from "../src/manager";
import { BoilerSimulator } from "./boiler-simulator";

vi.mock("homey", () => ({ default: { Driver: class {} } }));

import BoilerDriver from "../drivers/smart-boiler/driver";

function pairingSession() {
  const handlers = new Map<string, (data?: unknown) => Promise<unknown>>();
  const emit = vi.fn(async () => {});
  return {
    session: {
      setHandler: (
        key: string,
        handler: (data?: unknown) => Promise<unknown>,
      ) => handlers.set(key, handler),
      emit,
    } as unknown as Homey.Driver.PairSession,
    send: async (event: string, data?: unknown) => handlers.get(event)?.(data),
    emit,
  };
}

it.each([false, true])(
  "hands the verified session to monitoring without reconnecting (debug %s)",
  async (debug) => {
    const address = "112233aabbcc";
    const boiler = new BoilerSimulator();
    boiler.ignore.add(Op.upper);
    boiler.ignore.add(Op.lower);
    boiler.values.set(Op.heating, "invalid");
    const log = vi.fn();
    const driver = Object.assign(new BoilerDriver(), {
      homey: {
        __: (key: string) => key,
        setTimeout,
        clearTimeout,
        env: debug ? { DRAZICE_DEBUG: "1" } : {},
      },
      getDevices: () => [],
      log,
      radio: {
        candidates: async () => [
          { address, uuid: "sdk-1", label: "Lab", advertisedService: true },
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
      result: {
        data: { id: string };
        store: { ticket: string };
      };
    };
    expect(state.result).toEqual({
      name: "Lab",
      data: { id: address },
      store: { ticket: expect.any(String) },
    });
    expect(await duplicate.send("scan")).toEqual([]);
    expect(first.emit.mock.calls).toEqual(
      ["working", "pin", "authorizing", "reading", "done"].map((state) => [
        "pair_update",
        { state },
      ]),
    );
    expect(boiler.active).toBe(true);
    expect(boiler.operations).not.toContain(Op.upper);
    expect(boiler.operations).not.toContain(Op.lower);
    if (!debug) {
      expect(log).not.toHaveBeenCalled();
    } else
      expect(log.mock.calls).toEqual([
        ["pair", "ble_connect"],
        ["pair", "gatt_ready"],
        ["pair", "waiting_for_pin"],
        ["pair", "pin_submitted"],
        ["pair", "authenticated"],
        ...["errors", "mode", "target", "heating"].map((field) => [
          "pair",
          "read",
          expect.stringMatching(
            new RegExp(`^${field} write=\\d+ms reply=\\d+ms$`),
          ),
        ]),
        ["pair", "telemetry", "errors,mode,target"],
        ["pair", "protocol", "heating:number_format"],
        ["pair", "device_ready"],
      ]);
    // Homey can close the view before the new device finishes initializing.
    await first.send("disconnect");
    const ticket = state.result.store.ticket;
    expect(driver.takeTicket(ticket, "112233aabbcd")).toBeUndefined();
    expect(driver.takeTicket("wrong", address)).toBeUndefined();
    const pending = driver.takeTicket(ticket, address)!;
    expect(pending.id).toBe([...boiler.bonds][0]);
    expect(pending.uuid).toBe("sdk-1");
    expect(driver.takeTicket(ticket, address)).toBeUndefined();
    const fallback = vi.fn(async () => {
      throw new Error("GATT fails after reconnect");
    });
    const manager = new ConnectionManager(
      { open: fallback },
      pending.id,
      { pollMs: 10_000, staleMs: 60_000, paused: false },
      vi.fn(),
      vi.fn(),
    );
    try {
      expect(manager.start(pending.verified)).toBe(true);
      expect(manager.telemetry.valid()).toMatchObject({
        mode: { value: "smart" },
        target: { value: 65 },
      });
      expect(manager.diagnostics.rssi?.value).toBe(-76);
      boiler.ignore.clear();
      boiler.values.set(Op.heating, "1");
      await manager.refresh();
      expect(manager.telemetry.valid().upper?.value).toBe(60.2);
      expect(manager.telemetry.valid().lower?.value).toBe(32.5);
      expect(boiler.operations.filter((op) => op === Op.identify)).toHaveLength(
        1,
      );
      expect(boiler.operations.filter((op) => op === Op.errors)).toHaveLength(
        1,
      );
      expect(fallback).not.toHaveBeenCalled();
      expect(boiler.closeCount).toBe(0);
    } finally {
      await manager.stop();
    }
    expect(boiler.closeCount).toBe(1);
  },
);

it.each(["timeout", "shutdown", "pin"])(
  "releases an unclaimed connection on %s",
  async (cause) => {
    const address = "112233aabbcc";
    const boiler = new BoilerSimulator();
    let expire: (() => void) | undefined;
    const driver = Object.assign(new BoilerDriver(), {
      homey: {
        __: String,
        setTimeout: vi.fn((callback: () => void) => {
          expire = callback;
        }),
        clearTimeout: vi.fn(),
      },
      getDevices: () => [],
      log: vi.fn(),
      radio: {
        candidates: async () => [
          { address, label: "Lab", advertisedService: true },
        ],
        transport: () => boiler,
      },
    });
    const view = pairingSession();
    await driver.onPair(view.session);
    await view.send("scan");
    await view.send("pair_start", address);
    await vi.waitFor(async () =>
      expect(await view.send("pair_status")).toMatchObject({ state: "pin" }),
    );
    if (cause === "pin") {
      await driver.onUninit();
      await vi.waitFor(() => expect(boiler.active).toBe(false));
      expect(boiler.operations).not.toContain(Op.pin);
      return;
    }
    await view.send("pair_pin", "1234");
    await vi.waitFor(async () =>
      expect(await view.send("pair_status")).toMatchObject({ state: "done" }),
    );
    await view.send("disconnect");
    expect(boiler.active).toBe(true);
    expect(driver.homey.setTimeout).toHaveBeenCalledWith(
      expect.any(Function),
      60_000,
    );
    if (cause === "shutdown") await driver.onUninit();
    else expire?.();
    expect(boiler.active).toBe(false);
    expect(boiler.closeCount).toBe(1);
  },
);

it.each(["pair", "repair"])(
  "renders pushed PIN and telemetry states in the %s view",
  async (view) => {
    const repair = view === "repair";
    const elements = new Map<
      string,
      {
        hidden: boolean;
        value: string;
        textContent: string;
        focus: ReturnType<typeof vi.fn>;
        addEventListener: ReturnType<typeof vi.fn>;
        replaceChildren: ReturnType<typeof vi.fn>;
      }
    >();
    const root = {
      dataset: { repair: String(repair) },
      isConnected: true,
      querySelector(id: string) {
        if (!elements.has(id))
          elements.set(id, {
            hidden: true,
            value: "",
            textContent: "",
            focus: vi.fn(),
            addEventListener: vi.fn(),
            replaceChildren: vi.fn(),
          });
        return elements.get(id)!;
      },
    };
    const result = {
      data: { id: "112233aabbcc" },
      store: { ticket: "synthetic-ticket" },
    };
    const homey = {
      __: String,
      setTitle: vi.fn(),
      on: vi.fn<
        (
          event: string,
          handler: (state: { state: string }) => Promise<void>,
        ) => void
      >(),
      emit: vi.fn(async (event: string) =>
        event === "scan" ? [] : { result },
      ),
      done: vi.fn(),
      createDevice: vi.fn(async () => {}),
    };
    runInNewContext(
      readFileSync(`drivers/smart-boiler/${view}/setup.js`, "utf8"),
      { document: { getElementById: () => root }, Homey: homey },
    );
    const [event, update] = homey.on.mock.calls[0]!;
    expect(event).toBe("pair_update");
    await update({ state: "pin" });
    expect(root.querySelector("#challenge").hidden).toBe(false);
    await update({ state: "authorizing" });
    expect(root.querySelector("#challenge").hidden).toBe(true);
    expect(root.querySelector("#status").textContent).toBe("pair.authorizing");
    await update({ state: "reading" });
    expect(root.querySelector("#status").textContent).toBe("pair.reading");
    await Promise.all([update({ state: "done" }), update({ state: "done" })]);
    expect(homey.done).toHaveBeenCalledOnce();
    if (repair) {
      expect(homey.createDevice).not.toHaveBeenCalled();
    } else {
      expect(homey.createDevice).toHaveBeenCalledExactlyOnceWith(result);
    }
  },
);
