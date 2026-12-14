import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const markerPath = (root) => join(root, ".runtime", "manual-sensor-start.json");

// A warm-up can last at most 24 hours. Trim old receipts only when recording a
// new activation, not on every reading. Receipts contain no readings or URLs.
async function pruneWarmupReceipts(directory) {
  const cutoff = Date.now() - 48 * 60 * 60_000;
  for (const name of await readdir(directory)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const path = join(directory, name);
    const entry = await lstat(path);
    if (entry.isFile() && entry.size === 0 && entry.mtimeMs < cutoff) await rm(path, { force: true });
  }
}

export function createWarmupCompletionStore(root, config) {
  const directory = join(root, ".runtime", "warmup-completions");
  const endpoint = config.source === "nightscout" ? config.nightscout?.url
    : config.source === "json" ? config.jsonSource?.url : null;
  let confirmedStart = null;

  function pathFor(time) {
    const fingerprint = createHash("sha256").update(JSON.stringify([config.source, endpoint, time])).digest("hex");
    return join(directory, fingerprint);
  }

  return {
    async has(startedAt) {
      const time = startedAt instanceof Date ? startedAt.getTime() : NaN;
      if (!endpoint || !Number.isFinite(time)) return false;
      if (confirmedStart === time) return true;
      try {
        const entry = await lstat(pathFor(time));
        if (!entry.isFile() || entry.size !== 0) return false;
        confirmedStart = time;
        return true;
      } catch { return false; }
    },
    async confirm(startedAt) {
      const time = startedAt instanceof Date ? startedAt.getTime() : NaN;
      if (!endpoint || !Number.isFinite(time) || confirmedStart === time) return;
      confirmedStart = time;
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        // Exclusive creation is atomic even for overlapping workers. The empty
        // file is sufficient proof; its name identifies only this source/start.
        await writeFile(pathFor(time), "", { flag: "wx", mode: 0o600 });
        await pruneWarmupReceipts(directory);
      } catch {
        // A concurrent receipt or unavailable storage never blocks a real reading.
      }
    },
  };
}

function parseStart(startedAt, warmupMinutes) {
  // The Windows picker converts the selected local time to an explicit UTC instant.
  if (typeof startedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(startedAt)) return null;
  const time = Date.parse(startedAt);
  if (!Number.isFinite(time) || time > Date.now() || time < 0) return null;
  const date = new Date(time);
  if (date.toISOString().slice(0, 19) !== startedAt.slice(0, 19)) return null;
  if (warmupMinutes !== null && !(Number.isInteger(warmupMinutes) && warmupMinutes >= 1 && warmupMinutes <= 1440)) return null;
  return { startedAt: date, warmupMinutes, source: "manual" };
}

export async function readManualSensorStart(root) {
  try {
    const marker = JSON.parse(await readFile(markerPath(root), "utf8"));
    if (marker?.version !== 1) return null;
    return parseStart(marker.startedAt, marker.warmupMinutes);
  } catch {
    // A missing or unreadable optional marker is not evidence of sensor warm-up.
    return null;
  }
}

async function main() {
  const [action, root, startedAt, duration, ...extra] = process.argv.slice(2);
  if (!root || extra.length) throw new Error("Invalid arguments");
  const path = markerPath(root);
  if (action === "clear" && startedAt === undefined) {
    await rm(path, { force: true });
    return;
  }
  if (action === "get" && startedAt === undefined) {
    process.stdout.write(JSON.stringify(await readManualSensorStart(root)) + "\n");
    return;
  }
  const record = parseStart(startedAt, duration === undefined ? null : Number(duration));
  if (action !== "set" || !record) throw new Error("Invalid activation time or duration");
  const marker = { version: 1, startedAt: record.startedAt, warmupMinutes: record.warmupMinutes };
  await mkdir(dirname(path), { recursive: true });
  const pending = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(pending, JSON.stringify(marker) + "\n", { flag: "wx", mode: 0o600 });
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write("The local sensor activation record could not be read or updated.\n");
    process.exitCode = 1;
  });
}
