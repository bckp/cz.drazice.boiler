import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { capabilityValues } from "../src/presentation";

const read = (name: string) => readFileSync(name, "utf8");
type LanguageTree = { [key: string]: string | LanguageTree };
function keys(tree: LanguageTree, prefix = ""): string[] {
  return Object.entries(tree)
    .flatMap(([key, value]) =>
      typeof value === "string"
        ? [prefix + key]
        : keys(value, prefix + key + "."),
    )
    .sort();
}

it("defines every projected capability and makes the custom ones read-only", () => {
  const { capabilities } = JSON.parse(
    read("drivers/smart-boiler/driver.compose.json"),
  ) as { capabilities: string[] };
  for (const key of Object.keys(capabilityValues({}, (key) => key)))
    expect(capabilities).toContain(key);
  for (const id of capabilities.filter((id) => id.startsWith("drazice_"))) {
    const capability = JSON.parse(
      read(`.homeycompose/capabilities/${id}.json`),
    );
    expect(capability).toMatchObject({
      getable: true,
      setable: false,
      insights: false,
      title: { en: expect.any(String), cs: expect.any(String) },
    });
  }
});

it("configures the matching thermostat activity as a read-only input", () => {
  const driver = JSON.parse(read("drivers/smart-boiler/driver.compose.json"));
  const activity = "thermostat_mode.average";
  expect(driver.capabilities).toContain(activity);
  expect(driver.capabilitiesOptions[activity]).toMatchObject({
    setable: false,
    uiComponent: null,
    preventInsights: true,
  });
});

it("publishes one Homey power capability and marks it as estimated", () => {
  const driver = JSON.parse(read("drivers/smart-boiler/driver.compose.json"));
  expect(driver.capabilities).toContain("measure_power");
  expect(driver.capabilitiesOptions.measure_power.approximated).toBe(true);
  expect(driver.capabilities).not.toContain("meter_power");
});

it("keeps the release version, application ID and store notes aligned", () => {
  const app = JSON.parse(read(".homeycompose/app.json"));
  const generated = JSON.parse(read("app.json"));
  const manifest = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  const changelog = JSON.parse(read(".homeychangelog.json"));

  expect(generated).toMatchObject({ id: app.id, version: app.version });
  expect(manifest.version).toBe(app.version);
  expect(lock.version).toBe(app.version);
  expect(lock.packages[""].version).toBe(app.version);
  expect(changelog[app.version]).toMatchObject({
    en: expect.stringMatching(/\S/),
    cs: expect.stringMatching(/\S/),
  });
});

it("places the system mode picker after the temperature control with the same choices as Flow", () => {
  const id = "heater_operation_mode.drazice";
  const { capabilities, capabilitiesOptions } = JSON.parse(
    read("drivers/smart-boiler/driver.compose.json"),
  ) as {
    capabilities: string[];
    capabilitiesOptions: Record<string, { values: { id: string }[] }>;
  };
  const { actions } = JSON.parse(
    read("drivers/smart-boiler/driver.flow.compose.json"),
  ) as { actions: { id: string; args?: { values: { id: string }[] }[] }[] };
  const flow = actions.find((card) => card.id === "set_operating_mode");
  expect(capabilities.slice(0, 3)).toEqual([
    "target_temperature.average",
    "measure_temperature.average",
    id,
  ]);
  expect(capabilitiesOptions[id]?.values.map((choice) => choice.id)).toEqual(
    flow?.args?.[0]?.values.map((choice) => choice.id),
  );
});

it("keeps matching locale keys and pairing and repair scripts", () => {
  const en = JSON.parse(read("locales/en.json")) as LanguageTree;
  const cs = JSON.parse(read("locales/cs.json")) as LanguageTree;
  expect(keys(en)).toEqual(keys(cs));
  expect(read("drivers/smart-boiler/pair/setup.js")).toBe(
    read("drivers/smart-boiler/repair/setup.js"),
  );
});
