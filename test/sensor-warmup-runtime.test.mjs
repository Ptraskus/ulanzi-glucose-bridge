import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { run } from "../src/index.mjs";
import { AwtrixClient } from "../src/awtrix-client.mjs";

test("real-source activation selects the newest session and distinguishes expected empty data from an outage", async (t) => {
  const now = Date.parse("2026-03-02T12:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const root = await mkdtemp(join(tmpdir(), "ulanzi-warmup-"));
  const previousDir = process.cwd();
  const previousEnv = { ...process.env };
  const local = join(root, ".runtime");
  const marker = join(local, "manual-sensor-start.json");
  const status = join(local, "status.json");
  let start = now - 10 * 60_000;
  let reading = [];
  let sounds = 0;
  let display;
  let onDisplay;
  const writeStart = (startedAt, warmupMinutes) => writeFile(marker, JSON.stringify({
    version: 1, startedAt: new Date(startedAt), warmupMinutes,
  }));
  t.mock.method(globalThis, "fetch", async (url, options) => {
    switch (url.pathname) {
      case "/api/v1/entries/sgv.json":
      case "/json":
        return reading === "outage" ? new Response(null, { status: 503 }) : Response.json(reading);
      case "/api/v1/treatments.json":
        return Response.json(url.searchParams.get("find[eventType]") === "Sensor Change"
          ? [{ eventType: "Sensor Change", created_at: new Date(start) }] : []);
      case "/api/custom":
        display = JSON.parse(options.body);
        if (onDisplay) await onDisplay(display);
        break;
      case "/api/rtttl":
        sounds++;
        break;
      default:
        throw new Error("Unexpected fixture request");
    }
    return new Response("OK");
  });
  try {
    process.chdir(root);
    await mkdir(local);
    Object.assign(process.env, {
      APP_LANGUAGE: "en", NIGHTSCOUT_URL: "https://nightscout.test", NIGHTSCOUT_API_SECRET: "", NIGHTSCOUT_TOKEN: "",
      JSON_SOURCE_URL: "https://feed.test/json", JSON_SOURCE_TOKEN: "", AWTRIX_HOST: "http://clock.test",
      AWTRIX_API: "3", AWTRIX_USERNAME: "", AWTRIX_PASSWORD: "", AWTRIX_ACTIVATE_ON_UPDATE: "false",
      SENSOR_LIFETIME_DAYS: "14", SENSOR_WARMUP_MINUTES: "45", GLUCOSE_ALARM_ENABLED: "true",
      GLUCOSE_ALARM_NO_DATA_ENABLED: "true", GLUCOSE_ALARM_ON_STARTUP_EXTREME: "true",
      LOW_THRESHOLD_MGDL: "70", GLUCOSE_ALARM_LOW_THRESHOLD_MGDL: "70",
      STALE_AFTER_MINUTES: "15", REQUEST_TIMEOUT_SECONDS: "2", ULANZI_STATUS_FILE: status,
      ULANZI_STOP_FILE: "", ULANZI_COMMAND_FILE: "", ULANZI_ALARM_STATE_FILE: "", LOG_LEVEL: "error",
    });
    const cycle = async (source = "nightscout", code = 0) => {
      sounds = 0;
      assert.equal(await run(["--once", `--source=${source}`]), code);
      return JSON.parse(await readFile(status, "utf8"));
    };
    const auto = await cycle();
    assert.equal(display.text, "WAIT 35m");
    assert.equal(display.color, "#FF8C00");
    assert.equal(auto.source.state, "connected");
    assert.equal(auto.sound.pendingKind, null);
    assert.equal(sounds, 0);

    await writeStart(start, null);
    assert.equal((await cycle()).sensor.expectedEndAt, auto.sensor.expectedEndAt);
    assert.equal(display.text, "WAIT");
    await writeStart(now - 60_000, null);
    const manual = await cycle();
    assert.equal(display.text, "WAIT");
    assert.equal(manual.sensor.expectedEndAt, null);
    start = now - 15_000;
    assert.equal((await cycle()).sensor.warmupMinutesRemaining, 45);

    reading = "outage";
    assert.equal((await cycle("nightscout", 1)).healthStatus, "degraded");
    assert.equal(display.text, "NO DATA");
    assert.equal(sounds, 1);
    reading = { valueMgDl: 40, trend: "down", timestamp: now - 90_000 };
    assert.equal((await cycle("json")).kind, "sensor-warmup");
    assert.equal(display.text, "WAIT");
    assert.equal(sounds, 0);
    reading.timestamp = now;
    assert.equal((await cycle("json")).kind, "low");
    assert.equal(sounds, 1);
    assert.equal((await cycle("mock")).source.simulated, true);
    assert.equal(display.text, "DEMO");
    assert.equal(sounds, 0);

    // Completion survives a restart even when automatic alarms had no state to save.
    process.env.GLUCOSE_ALARM_ENABLED = "false";
    reading = [{ sgv: 110, direction: "Flat", date: now }];
    assert.equal((await cycle()).kind, "in-range");
    assert.equal(sounds, 0);
    process.env.GLUCOSE_ALARM_ENABLED = "true";
    reading = [];
    assert.equal((await cycle("nightscout", 1)).kind, "unavailable");
    assert.equal(display.text, "NO DATA");
    assert.equal(sounds, 1);

    // Activation committed while waiting for the clock must beat an earlier low.
    const prepare = AwtrixClient.prototype.prepareConnection;
    const duringDiscovery = t.mock.method(AwtrixClient.prototype, "prepareConnection", async function (signal) {
      await writeStart(now, 20);
      return prepare.call(this, signal);
    });
    reading = { valueMgDl: 40, trend: "down", timestamp: now - 5_000 };
    const during = await cycle("json");
    assert.equal(during.kind, "sensor-warmup");
    assert.equal(display.text, "WAIT 20m");
    assert.equal(sounds, 0);
    duringDiscovery.mock.restore();

    // A sample observed before a new activation can carry a slightly future
    // timestamp. It must not block the first real reading in the new session.
    await rm(marker);
    reading = { valueMgDl: 200, trend: "flat", timestamp: now + 120_000 };
    const writes = [];
    onDisplay = async (payload) => {
      writes.push(payload.text);
      if (writes.length === 1) {
        t.mock.timers.tick(30_000);
        await writeStart(Date.now(), 20);
        reading = { valueMgDl: 100, trend: "flat", timestamp: Date.now() };
      } else {
        setImmediate(() => process.emit("SIGTERM"));
      }
    };
    const stopIfPollingStalls = setTimeout(() => process.emit("SIGTERM"), 5_000);
    try {
      assert.equal(await run(["--source=json"]), 0);
      assert.deepEqual(writes, ["200 -", "100 -"]);
      assert.equal(sounds, 0);
    } finally { clearTimeout(stopIfPollingStalls); }
  } finally {
    process.chdir(previousDir);
    for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
    Object.assign(process.env, previousEnv);
    await rm(root, { recursive: true, force: true });
  }
});
