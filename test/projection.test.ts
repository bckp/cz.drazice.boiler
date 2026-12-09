import { afterEach, expect, it, vi } from "vitest";
import { ProjectionUpdates } from "../src/projection";

afterEach(() => vi.useRealTimers());

it("backs off only the failed publication and resets the delay after success", async () => {
  vi.useFakeTimers();
  const report = vi.fn();
  const updates = new ProjectionUpdates(vi.fn(), report);
  const settings = vi.fn(async () => {
    throw new Error("Unavailable");
  });
  const other = vi.fn(async () => {});
  const start = Date.now();

  expect(await updates.publish("settings", settings)).toBe(false);
  expect(updates.retryAt).toBe(start + 1_000);
  expect(await updates.publish("settings", settings)).toBe(false);
  expect(settings).toHaveBeenCalledOnce();
  expect(await updates.publish("capability", other)).toBe(true);

  await vi.advanceTimersByTimeAsync(1_000);
  updates.retryAt = Infinity;
  expect(await updates.publish("settings", settings)).toBe(false);
  expect(updates.retryAt).toBe(start + 3_000);
  expect(report).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await updates.publish("settings", other)).toBe(true);
  updates.retryAt = Infinity;
  expect(await updates.publish("settings", settings)).toBe(false);
  expect(updates.retryAt).toBe(start + 4_000);
});

it("does not repeat a publication while the underlying SDK write is still pending", async () => {
  vi.useFakeTimers();
  const changed = vi.fn();
  const updates = new ProjectionUpdates(changed, vi.fn());
  let resolve: () => void = () => {};
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  const write = vi.fn(() => promise);

  const pending = updates.publish("settings", write);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await pending).toBe(false);
  expect(updates.retryAt).toBe(Infinity);
  expect(await updates.publish("settings", write)).toBe(false);
  expect(write).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1_000);
  resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(changed).toHaveBeenCalledOnce();
  updates.close();
  expect(await updates.publish("settings", write)).toBe(false);
  expect(write).toHaveBeenCalledOnce();
});
