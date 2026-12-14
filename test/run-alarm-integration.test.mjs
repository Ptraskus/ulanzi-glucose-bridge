import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { run } from "../src/index.mjs";

const originalFetch = globalThis.fetch;
const originalCwd = process.cwd();
let isolatedRoot;

test.before(async () => {
  isolatedRoot = await mkdtemp(join(tmpdir(), "ulanzi-alarm-runtime-"));
  process.chdir(isolatedRoot);
});

test.after(async () => {
  process.chdir(originalCwd);
  if (isolatedRoot) await rm(isolatedRoot, { recursive: true, force: true });
});

async function runScenario(valueMgDl, options = {}) {
  const ownsTemporaryDirectory = !options.temporaryDirectory;
  const temporaryDirectory =
    options.temporaryDirectory ?? await mkdtemp(join(tmpdir(), "ulanzi-alarm-test-"));
  const statusPath = join(temporaryDirectory, "status.json");
  const alarmStatePath = join(temporaryDirectory, "alarm-state.json");
  const commandPath = join(temporaryDirectory, "command.json");
  const calls = [];
  const source = options.source ?? (options.expiredSensor ? "nightscout" : "json");
  const overrides = {
    GLUCOSE_SOURCE: options.configuredSource ?? source,
    JSON_SOURCE_URL: "https://source.test/reading",
    JSON_SOURCE_TOKEN: "",
    NIGHTSCOUT_URL: "https://nightscout.test",
    NIGHTSCOUT_TOKEN: "",
    NIGHTSCOUT_API_SECRET: "",
    SENSOR_LIFETIME_DAYS: options.expiredSensor ? "1" : "0",
    AWTRIX_HOST: "http://clock.test",
    AWTRIX_API: options.api ?? "ng",
    AWTRIX_APP_NAME: "glicemia",
    AWTRIX_ACTIVATE_ON_UPDATE: "false",
    AWTRIX_STALE_EXPIRY: "remove",
    AWTRIX_USERNAME: "",
    AWTRIX_PASSWORD: "",
    POLL_INTERVAL_SECONDS: "60",
    STALE_AFTER_MINUTES: "15",
    LOW_THRESHOLD_MGDL: String(options.visualLow ?? 70),
    HIGH_THRESHOLD_MGDL: String(options.visualHigh ?? 180),
    DISPLAY_UNITS: "mgdl",
    REQUEST_TIMEOUT_SECONDS: "10",
    DISPLAY_DURATION_SECONDS: "10",
    COLOR_LOW: "#FF3131",
    COLOR_HIGH: "#FF8C00",
    COLOR_IN_RANGE: "#00D26A",
    COLOR_UNAVAILABLE: "#FF3131",
    GLUCOSE_ALARM_ENABLED: "true",
    GLUCOSE_ALARM_LOW_THRESHOLD_MGDL: String(options.alarmLow ?? options.visualLow ?? 70),
    GLUCOSE_ALARM_HIGH_THRESHOLD_MGDL: String(options.alarmHigh ?? options.visualHigh ?? 180),
    GLUCOSE_ALARM_UP_SLIGHT_THRESHOLD_MGDL: "140",
    GLUCOSE_ALARM_DOWN_THRESHOLD_MGDL: String(options.downThreshold ?? 90),
    GLUCOSE_ALARM_DOUBLE_UP_ENABLED: "true",
    GLUCOSE_ALARM_NO_DATA_ENABLED: "true",
    GLUCOSE_ALARM_HYSTERESIS_MGDL: "5",
    GLUCOSE_ALARM_COOLDOWN_MINUTES: "5",
    GLUCOSE_ALARM_ON_STARTUP_EXTREME: "true",
    GLUCOSE_ALARM_ON_RECOVERY_EXTREME: "true",
    GLUCOSE_ALARM_MAX_DELIVERY_ATTEMPTS: "3",
    GLUCOSE_ALARM_DELIVERY_RETRY_SECONDS: "30",
    MOCK_GLUCOSE_MGDL: String(valueMgDl),
    MOCK_TREND: options.trend ?? "up-slight",
    MOCK_AGE_MINUTES: String(options.ageMinutes ?? 0),
    LOG_LEVEL: "error",
    ULANZI_INSTANCE_ID: `test-${valueMgDl}`,
    ULANZI_STATUS_FILE: statusPath,
    ULANZI_ALARM_STATE_FILE: alarmStatePath,
    ULANZI_COMMAND_FILE: commandPath,
    ULANZI_STOP_FILE: "",
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  globalThis.fetch = async (url, requestOptions = {}) => {
    if (url.hostname === "source.test") {
      return Response.json({ valueMgDl, trend: options.trend ?? "up-slight", timestamp: Date.now() });
    }
    if (url.hostname === "nightscout.test") {
      if (url.pathname.endsWith("/treatments.json")) {
        const eventType = url.searchParams.get("find[eventType]");
        return Response.json(eventType === "Sensor Start" ? [{
          eventType, created_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        }] : []);
      }
      if (url.pathname.endsWith("/entries/sgv.json")) {
        return Response.json([{
          sgv: valueMgDl, direction: options.trend ?? "Flat",
          date: Date.now() - (options.ageMinutes ?? 0) * 60_000,
        }]);
      }
      throw new Error("Unexpected Nightscout request");
    }
    calls.push({ url: String(url), options: requestOptions });
    if (options.testSound && url.pathname === "/api/v1/audio/play") {
      setImmediate(() => process.emit("SIGTERM"));
    }
    return new Response("OK", { status: 200 });
  };

  let stopIfTestCommandIsMissed;
  try {
    const argv = options.configuredSource ? [`--source=${source}`] : [];
    if (options.testSound) {
      await writeFile(commandPath, JSON.stringify({
        version: 1, command: "test-sound", requestId: "test-manual-sound",
        targetInstanceId: overrides.ULANZI_INSTANCE_ID, createdAt: new Date().toISOString(),
      }));
      stopIfTestCommandIsMissed = setTimeout(() => process.emit("SIGTERM"), 5_000);
    } else argv.push("--once");
    const exitCode = await run(argv);
    let alarmState = null;
    try {
      alarmState = JSON.parse(await readFile(alarmStatePath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return {
      exitCode,
      calls,
      status: JSON.parse(await readFile(statusPath, "utf8")),
      alarmState,
    };
  } finally {
    clearTimeout(stopIfTestCommandIsMissed);
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (ownsTemporaryDirectory) {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
}

test("ciclo completo toca seta diagonal em 141 e confirma no status v2", async () => {
  const result = await runScenario(141);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    result.calls.map((call) => new URL(call.url).pathname),
    ["/api/v1/apps/pushed/glicemia", "/api/v1/audio/play"],
  );
  assert.equal(result.status.version, 2);
  assert.equal(result.status.source.state, "connected");
  assert.equal(result.status.tc001.state, "confirmed");
  assert.equal(result.status.sound.state, "confirmed");
  assert.equal(result.status.sound.lastKind, "up");
  assert.equal(result.alarmState.pending, null);
});

test("configured or CLI mock data stays marked and cannot create an automatic alarm record", async () => {
  for (const options of [{ api: "ng", trend: "down" }, { api: "3", ageMinutes: 20, configuredSource: "json" }]) {
    const result = await runScenario(40, { ...options, source: "mock" });
    assert.equal(result.exitCode, 0);
    assert.equal(result.status.source.mode, "mock");
    assert.equal(result.status.source.simulated, true);
    assert.equal(result.status.sound.enabled, false);
    assert.equal(result.status.sound.pendingKind, null);
    assert.equal(result.alarmState, null);
    assert.equal(result.calls.length, 1, "only a display write is allowed");
    const payload = JSON.parse(result.calls[0].options.body);
    if (options.api === "3") {
      assert.equal(result.status.kind, "unavailable");
      assert.equal(payload.text, "DEMO");
    } else {
      assert.equal(result.status.kind, "low");
      assert.equal(result.status.text, "40 v");
      assert.equal(payload.draw.length, 2);
    }
  }
});

test("switching real to demo and back does not touch the real alarm history or suppress a new real episode", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "ulanzi-demo-switch-"));
  const statePath = join(temporaryDirectory, "alarm-state.json");
  try {
    const real = await runScenario(70, { temporaryDirectory, trend: "flat" });
    assert.equal(real.status.source.mode, "json");
    assert.equal(real.status.source.simulated, false);
    assert.equal(real.status.sound.lastKind, null);
    const original = await readFile(statePath, "utf8");
    const demo = await runScenario(200, { temporaryDirectory, source: "mock", trend: "flat" });
    assert.equal(demo.status.sound.lastKind, null);
    assert.equal(demo.status.sound.pendingKind, null);
    assert.equal(await readFile(statePath, "utf8"), original);
    const nextReal = await runScenario(200, { temporaryDirectory, trend: "flat", configuredSource: "mock" });
    assert.equal(nextReal.status.source.simulated, false);
    assert.equal(nextReal.status.sound.lastKind, "high");
    assert.ok(nextReal.calls.some(({ url }) => url.endsWith("/api/v1/audio/play")));
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("a user-requested sound test remains available while automatic demo alarms are disabled", async () => {
  const result = await runScenario(200, { source: "mock", testSound: true });
  assert.equal(result.status.sound.enabled, false);
  assert.equal(result.status.sound.lastOrigin, "test");
  assert.equal(result.status.sound.lastTestState, "confirmed");
  assert.equal(result.calls.filter(({ url }) => url.endsWith("/api/v1/audio/play")).length, 1);
  assert.equal(result.alarmState, null);
});

test("ciclo completo nao toca seta diagonal exatamente em 140", async () => {
  const result = await runScenario(140);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    result.calls.map((call) => new URL(call.url).pathname),
    ["/api/v1/apps/pushed/glicemia"],
  );
  assert.equal(result.status.sound.state, "idle");
  assert.equal(result.status.sound.lastConfirmedAt, null);
});

for (const trend of ["down", "down-slight"]) {
  test(`ciclo completo toca alerta de queda com ${trend} abaixo de 90`, async () => {
    const result = await runScenario(89, { trend });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(
      result.calls.map((call) => new URL(call.url).pathname),
      ["/api/v1/apps/pushed/glicemia", "/api/v1/audio/play"],
    );
    assert.equal(result.status.sound.state, "confirmed");
    assert.equal(result.status.sound.lastKind, "down");
    assert.equal(result.alarmState.pending, null);
  });
}

test("ciclo completo nao toca seta para baixo exatamente em 90", async () => {
  const result = await runScenario(90, { trend: "down" });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    result.calls.map((call) => new URL(call.url).pathname),
    ["/api/v1/apps/pushed/glicemia"],
  );
  assert.equal(result.status.sound.state, "idle");
  assert.equal(result.status.sound.lastConfirmedAt, null);
});

test("ciclo usa limite sonoro mesmo quando a cor do visor ainda esta na faixa", async () => {
  const result = await runScenario(190, {
    trend: "flat",
    visualHigh: 250,
    alarmHigh: 180,
  });
  assert.deepEqual(
    result.calls.map((call) => new URL(call.url).pathname),
    ["/api/v1/apps/pushed/glicemia", "/api/v1/audio/play"],
  );
  assert.equal(result.status.sound.lastKind, "high");
});

test("the replacement display does not silence fresh threshold or trend alarms or alarm on stale data", async () => {
  for (const [value, trend, ageMinutes, expectedAlarm] of [
    [190, "Flat", 0, "high"],
    [110, "SingleUp", 0, "up"],
    [190, "Flat", 15, null],
    [190, "Flat", 14.95, null],
  ]) {
    const result = await runScenario(value, {
      expiredSensor: true, visualHigh: 250, alarmHigh: 180, trend, ageMinutes,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.status.kind, "replace-sensor");
    assert.equal(result.status.sound.lastKind, expectedAlarm);
    assert.equal(result.calls.some(({ url }) => url.endsWith("/api/v1/audio/play")), Boolean(expectedAlarm));
  }
});

test("polling a repeated, slightly future sample cannot renew its original lifetime", async (t) => {
  const start = Date.parse("2026-02-15T12:00:00Z");
  const stamp = start + 3 * 60_000;
  const lifetimes = [];
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    t.mock.timers.tick(ms);
    return schedule(callback, 0, ...args);
  });
  const overrides = {
    GLUCOSE_SOURCE: "json", JSON_SOURCE_URL: "https://source.test/reading", JSON_SOURCE_TOKEN: "",
    AWTRIX_HOST: "http://clock.test", AWTRIX_API: "ng", AWTRIX_ACTIVATE_ON_UPDATE: "false",
    AWTRIX_USERNAME: "", AWTRIX_PASSWORD: "", POLL_INTERVAL_SECONDS: "60",
    STALE_AFTER_MINUTES: "2", REQUEST_TIMEOUT_SECONDS: "2", GLUCOSE_ALARM_ENABLED: "false",
    ULANZI_STATUS_FILE: "", ULANZI_STOP_FILE: "", ULANZI_COMMAND_FILE: "", LOG_LEVEL: "error",
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.hostname === "source.test") return Response.json({ valueMgDl: 120, trend: "flat", timestamp: stamp });
    const payload = JSON.parse(options.body);
    lifetimes.push(payload.lifetimeMs);
    if (lifetimes.length === 2) process.emit("SIGTERM");
    return new Response("OK");
  });
  try {
    assert.equal(await run(["--source=json"]), 0);
    assert.deepEqual(lifetimes, [120_000, 60_000]);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("dois ciclos com reinicio real restauram o estado e nao duplicam alarme alto", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "ulanzi-restart-test-"));
  try {
    const first = await runScenario(190, { temporaryDirectory, trend: "flat" });
    const second = await runScenario(190, { temporaryDirectory, trend: "flat" });
    assert.deepEqual(
      first.calls.map((call) => new URL(call.url).pathname),
      ["/api/v1/apps/pushed/glicemia", "/api/v1/audio/play"],
    );
    assert.deepEqual(
      second.calls.map((call) => new URL(call.url).pathname),
      ["/api/v1/apps/pushed/glicemia"],
    );
    assert.equal(second.status.sound.lastKind, "high");
    assert.ok(second.status.sound.lastConfirmedAt);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
