import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { capabilityValues } from "../src/presentation";

const read = (name: string) => readFileSync(name, "utf8");
const languages = "en nl de fr it sv no es da ru pl ko ar cs".split(" ");

function placeholders(text: string) {
  const args = text.match(/\[\[\w+\]\]|%n/g) ?? [];
  const conditions = text.match(/!\{\{[^|{}]+\|[^|{}]+\}\}/g) ?? [];
  return { args: args.sort(), conditions: conditions.length };
}

function localeStructure(language: string) {
  return JSON.parse(read(`locales/${language}.json`), (key, value) => {
    if (typeof value !== "string") return value;
    expect(value, `${language}: ${key}`).toMatch(/\S/);
    return placeholders(value);
  });
}

function checkLabels(value: unknown, path: string) {
  if (!value || typeof value !== "object") return;
  if ("en" in value && typeof value.en === "string") {
    const expected = placeholders(value.en);
    for (const language of languages) {
      const label = (value as Record<string, string>)[language];
      const location = `${path}.${language}`;
      expect(label, location).toMatch(/\S/);
      expect(placeholders(label!), location).toEqual(expected);
    }
    return;
  }
  for (const [key, child] of Object.entries(value))
    checkLabels(child, `${path}.${key}`);
}

it("defines every projected capability and keeps custom sensors read-only", () => {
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
      setable: id === "drazice_manual",
      insights: false,
      title: { en: expect.any(String), cs: expect.any(String) },
    });
  }
});

it("avoids duplicate Insights for the target, water temperatures and anode voltage", () => {
  const driver = JSON.parse(read("drivers/smart-boiler/driver.compose.json"));
  for (const id of [
    "target_temperature.average",
    "measure_temperature.average",
    "measure_temperature.upper",
    "measure_temperature.lower",
    "measure_voltage.anode",
  ]) {
    expect(driver.capabilities).toContain(id);
    expect(driver.capabilitiesOptions[id].preventInsights).toBe(true);
  }
});

it("defaults to immediate writes on both new and existing devices", () => {
  const settings = JSON.parse(
    read("drivers/smart-boiler/driver.settings.compose.json"),
  );
  expect(settings).toContainEqual(
    expect.objectContaining({
      id: "queue_controls",
      type: "checkbox",
      value: false,
    }),
  );
});

it("keeps buffered controls on sub-capabilities with separate app Flow actions", () => {
  const driver = JSON.parse(read("drivers/smart-boiler/driver.compose.json"));
  // Homey only generates automatic Flow cards for base capabilities.
  for (const id of [
    "target_temperature.average",
    "heater_operation_mode.drazice",
  ]) {
    expect(driver.capabilities).toContain(id);
    expect(driver.capabilities).not.toContain(id.split(".")[0]);
  }
});

it("keeps the quick action independent of the heating indicator", () => {
  const driver = JSON.parse(read("drivers/smart-boiler/driver.compose.json"));
  expect(driver.capabilities).toContain("drazice_manual");
  expect(driver.capabilities).not.toContain("button.manual_antifreeze");
  expect(driver.capabilitiesOptions.drazice_manual.uiState).toBe(false);
  expect(
    JSON.parse(read(".homeycompose/capabilities/drazice_manual.json")),
  ).toMatchObject({
    type: "boolean",
    getable: true,
    setable: true,
    uiComponent: "toggle",
    uiQuickAction: true,
    uiState: false,
  });
  expect(driver.capabilitiesOptions.drazice_heating.uiState).toBe(true);
});

it("offers frost protection and keeps manual controls at 40–80 °C", () => {
  const driver = JSON.parse(read("drivers/smart-boiler/driver.compose.json"));
  const flow = JSON.parse(
    read("drivers/smart-boiler/driver.flow.compose.json"),
  );
  const label = {
    en: "Frost protection",
    cs: "Ochrana před mrazem",
  };
  expect(
    driver.capabilitiesOptions["target_temperature.average"],
  ).toMatchObject({ min: 40, max: 80, step: 1 });
  expect(
    driver.capabilitiesOptions["heater_operation_mode.drazice"].values,
  ).toContainEqual({ id: "antifreeze", title: expect.objectContaining(label) });
  const action = (id: string) =>
    flow.actions.find((card: { id: string }) => card.id === id);
  expect(action("set_target_temperature").args[0]).toMatchObject({
    min: 40,
    max: 80,
  });
  expect(action("set_operating_mode").args[0].values).toContainEqual({
    id: "antifreeze",
    label: expect.objectContaining(label),
  });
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

it("includes matching app messages and store descriptions in all languages", () => {
  const en = localeStructure("en");
  for (const language of languages) {
    expect(localeStructure(language), language).toEqual(en);
    expect(
      read(language === "en" ? "README.txt" : `README.${language}.txt`),
    ).toMatch(/\S/);
  }
});

it("preserves translated labels, Flow arguments and condition variants", () => {
  const capabilities = ".homeycompose/capabilities";
  for (const file of [
    ".homeychangelog.json",
    ".homeycompose/app.json",
    "drivers/smart-boiler/driver.compose.json",
    "drivers/smart-boiler/driver.settings.compose.json",
    "drivers/smart-boiler/driver.flow.compose.json",
    ...readdirSync(capabilities)
      .filter((name) => name.endsWith(".json"))
      .map((name) => `${capabilities}/${name}`),
    "app.json",
  ])
    checkLabels(JSON.parse(read(file)), file);
});

it("keeps matching pairing and repair scripts", () => {
  expect(read("drivers/smart-boiler/pair/setup.js")).toBe(
    read("drivers/smart-boiler/repair/setup.js"),
  );
});
