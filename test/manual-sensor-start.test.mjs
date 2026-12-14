import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createWarmupCompletionStore, readManualSensorStart } from "../src/manual-sensor-start.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/manual-sensor-start.mjs", import.meta.url));
const started = "2025-03-15T10:00:00.000Z";

test("completed warm-up evidence survives restart without recording readings or crossing sources", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sensor-complete-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const activation = new Date(started);
  const config = { source: "json", jsonSource: { url: "https://example.test/private", token: "unused-fixture" } };
  const fresh = () => createWarmupCompletionStore(root, config);
  const worker = fresh();
  assert.equal(await worker.has(activation), false);
  await Promise.all([worker.confirm(activation), fresh().confirm(activation)]);
  assert.equal(await fresh().has(activation), true);
  const directory = join(root, ".runtime", "warmup-completions");
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[a-f0-9]{64}$/);
  const receipt = join(directory, files[0]);
  assert.equal(await readFile(receipt, "utf8"), "");
  await utimes(receipt, 1, 1);
  await worker.confirm(activation);
  assert.equal((await stat(receipt)).mtimeMs, 1000);
  assert.equal(await fresh().has(new Date(+activation + 1)), false);
  for (const other of [
    { source: "json", jsonSource: { url: "https://other.example.test/private" } },
    { source: "nightscout", nightscout: { url: config.jsonSource.url } },
    { source: "mock" },
  ]) assert.equal(await createWarmupCompletionStore(root, other).has(activation), false);
  await fresh().confirm(new Date(+activation + 1));
  assert.ok(!(await readdir(directory)).includes(files[0]), "old receipts are removed when another start is confirmed");
});

test("optional receipt storage cannot block live readings", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sensor-complete-unavailable-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ".runtime"), "not a directory");
  const store = createWarmupCompletionStore(root, { source: "json", jsonSource: { url: "https://example.test" } });
  const activation = new Date(started);
  assert.equal(await store.has(activation), false);
  await store.confirm(activation);
  assert.equal(await store.has(activation), true);
  assert.equal(await store.has(null), false);
});

test("local sensor activation survives restart, can omit the duration, and is removable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sensor-start-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const invoke = (action, ...args) => exec(process.execPath, [cli, action, root, ...args]);
  assert.equal(await readManualSensorStart(root), null);
  await invoke("set", started, "60");
  assert.deepEqual(await readManualSensorStart(root), {
    startedAt: new Date(started), warmupMinutes: 60, source: "manual",
  });
  for (const args of [
    ["2099-01-01T00:00:00.000Z", "60"], ["2025-02-31T00:00:00Z", "60"],
    ["2025-03-15T10:00:00", "60"], [started, "-1"], [started, "1.5"], [started, "1441"],
  ]) {
    await assert.rejects(invoke("set", ...args));
    assert.equal((await readManualSensorStart(root)).warmupMinutes, 60);
  }
  await invoke("set", "2025-03-15T10:00:00.0000000Z");
  assert.equal(JSON.parse((await invoke("get")).stdout).warmupMinutes, null);
  const files = await readdir(join(root, ".runtime"));
  assert.deepEqual(files, ["manual-sensor-start.json"]);
  const file = join(root, ".runtime", files[0]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 1, startedAt: started, warmupMinutes: null });
  await writeFile(file, "invalid");
  assert.equal(await readManualSensorStart(root), null);
  await invoke("clear");
  await invoke("clear");
  assert.equal(await readManualSensorStart(root), null);
});
