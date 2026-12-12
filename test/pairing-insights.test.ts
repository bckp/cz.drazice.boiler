import type Homey from "homey";
import { expect, it, vi } from "vitest";
import { Pairing } from "../src/pairing";
import { History } from "../src/insights";

it("serializes pairing, validates PIN input and populates only the agreed result", async () => {
  const pair = new Pairing<boolean>();
  expect(pair.state).toEqual({ state: "idle" });
  expect(() => pair.submit("12")).toThrow("pin_required");
  pair.start(async (pin) => (await pin()) === "0012");
  expect(pair.state).toEqual({ state: "pin" });
  expect(() => pair.start(async () => false)).toThrow("busy");
  expect(() => pair.submit([])).toThrow("pin_invalid");
  pair.submit("0012");
  await vi.waitFor(() =>
    expect(pair.state).toEqual({ state: "done", result: true }),
  );
});

it("cancels the PIN challenge without returning a device", async () => {
  const pair = new Pairing<string>();
  pair.start((pin) => pin());
  pair.cancel();
  await vi.waitFor(() =>
    expect(pair.state).toEqual({ state: "error", code: "disconnected" }),
  );
  expect(() => pair.start(async () => "unexpected")).toThrow("busy");
});

it("records only fresh samples and throttles unchanged measurements", async () => {
  const createEntry = vi.fn(async () => {});
  const getLog = vi.fn(async () => {
    throw new Error("missing");
  });
  const createLog = vi.fn(async () => ({ createEntry }));
  const homey = { insights: { getLog, createLog } } as unknown as Homey.Homey;
  const history = new History(homey, "001122334455", "Lab", (key) => key);
  const upper = { key: "upper" as const, units: "°C", value: 60, at: 1_000 };
  await history.add(upper, () => false);
  expect(createEntry).not.toHaveBeenCalled();
  await history.add(upper, () => true);
  await history.add({ ...upper, at: 2_000 }, () => true);
  await history.add({ ...upper, at: 3_000, value: 61 }, () => true);
  await history.add({ ...upper, at: 63_000, value: 61 }, () => true);
  expect(createLog).toHaveBeenCalledWith("drazice001122334455upper", {
    title: "Lab · metric.upper",
    units: "°C",
    type: "number",
  });
  expect(getLog).toHaveBeenCalledOnce();
  expect(createEntry.mock.calls).toEqual([[60], [61], [61]]);
});

it("deletes only Insights logs belonging to the deleted heater", async () => {
  const own = { id: "drazice001122334455upper" };
  const other = { id: "drazice001122334456upper" };
  const unrelated = { id: "unrelated" };
  const getLogs = vi.fn(async () => [own, other, unrelated]);
  const deleteLog = vi.fn(async () => {});
  const homey = { insights: { getLogs, deleteLog } } as unknown as Homey.Homey;
  await new History(homey, "001122334455", "Lab", String).remove();
  expect(deleteLog).toHaveBeenCalledExactlyOnceWith(own);
});
