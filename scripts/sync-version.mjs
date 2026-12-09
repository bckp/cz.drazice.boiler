import { spawnSync } from "node:child_process";
import { log } from "node:console";
import { readFile, writeFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { format } from "prettier";

const root = new URL("../", import.meta.url);
const composeFile = ".homeycompose/app.json";
const generatedFile = "app.json";

const read = (file) => readFile(new URL(file, root), "utf8");
const readJson = async (file) => JSON.parse(await read(file));

async function updateFile(file, content) {
  if ((await read(file)) !== content)
    await writeFile(new URL(file, root), content);
}

function runHomey(command) {
  const cli = fileURLToPath(new URL("node_modules/homey/bin/homey.js", root));
  const result = spawnSync(process.execPath, [cli, "app", command], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

async function syncVersion() {
  const { version } = await readJson(composeFile);
  if (typeof version !== "string" || !version.trim())
    throw new Error(`Missing version in ${composeFile}`);

  const manifest = await readJson("package.json");
  const lock = await readJson("package-lock.json");
  if (!lock.packages?.[""])
    throw new Error("Missing root package in package-lock.json");
  manifest.version = version;
  lock.version = version;
  lock.packages[""].version = version;

  await updateFile("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
  await updateFile("package-lock.json", `${JSON.stringify(lock, null, 2)}\n`);

  if ((await readJson(generatedFile)).version !== version) {
    const status = runHomey("build");
    if (status !== 0 || (await readJson(generatedFile)).version !== version)
      throw new Error(
        `Homey did not regenerate ${generatedFile} for ${version}`,
      );
  }

  for (const file of [composeFile, ".homeychangelog.json"])
    await updateFile(file, await format(await read(file), { filepath: file }));

  log(`Versions are synchronized at ${version}.`);
}

try {
  if (process.argv.includes("--publish"))
    process.exitCode = runHomey("publish");
} finally {
  await syncVersion();
}
